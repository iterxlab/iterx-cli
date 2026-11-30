// ===== INCLUDES =====
#include <Wire.h>
#include <limits.h>

// ===== DEFINES =====
#define PIN_INCREMENT_BUTTON 2
#define PIN_DECREMENT_BUTTON 3
#define OLED_WIDTH 128
#define OLED_HEIGHT 64
#define SERIAL_BAUD_RATE 9600
#define DEBOUNCE_MS 30
#define SSD1306_I2C_CONTROL_COMMAND 0x00
#define SSD1306_I2C_CONTROL_DATA 0x40

// ===== GLOBALS =====
uint8_t displayBuffer[OLED_WIDTH * OLED_HEIGHT / 8];
unsigned long counter = 0;
uint8_t oledAddress = 0;
bool oledOnline = false;
bool incrementArmed = true;
bool decrementArmed = true;

static const uint8_t DIGIT_FONT[10][5] PROGMEM = {
  {0x3E, 0x51, 0x49, 0x45, 0x3E},
  {0x00, 0x42, 0x7F, 0x40, 0x00},
  {0x42, 0x61, 0x51, 0x49, 0x46},
  {0x21, 0x41, 0x45, 0x4B, 0x31},
  {0x18, 0x14, 0x12, 0x7F, 0x10},
  {0x27, 0x45, 0x45, 0x45, 0x39},
  {0x3C, 0x4A, 0x49, 0x49, 0x30},
  {0x01, 0x71, 0x09, 0x05, 0x03},
  {0x36, 0x49, 0x49, 0x49, 0x36},
  {0x06, 0x49, 0x49, 0x29, 0x1E}
};

// ===== DECLARATIONS =====
bool probeOledAddress(uint8_t address);
void writeOledCommand(uint8_t command);
void initializeOled();
void clearFramebuffer();
void setDisplayPixel(int16_t x, int16_t y);
void fillDisplayRect(int16_t x, int16_t y, int16_t width, int16_t height);
void drawDigit(uint8_t digit, int16_t x, int16_t y, uint8_t scale);
void flushDisplayBuffer();
bool waitIncrementStableLow();
bool waitDecrementStableLow();
bool processIncrementPress();
bool processDecrementPress();
void updateDisplayAndSerial();

// ===== SETUP =====
void setup() {
  pinMode(PIN_INCREMENT_BUTTON, INPUT_PULLUP);
  pinMode(PIN_DECREMENT_BUTTON, INPUT_PULLUP);

  Serial.begin(SERIAL_BAUD_RATE);
  Wire.begin();
  Wire.setClock(400000L);

  if (probeOledAddress(0x3C)) {
    oledAddress = 0x3C;
  } else if (probeOledAddress(0x3D)) {
    oledAddress = 0x3D;
  }

  if (oledAddress != 0) {
    initializeOled();
    oledOnline = true;
  } else {
    Serial.println(F("OLED_INIT_FAILED"));
  }

  updateDisplayAndSerial();
}

// ===== LOOP =====
void loop() {
  if (digitalRead(PIN_INCREMENT_BUTTON) == HIGH) {
    incrementArmed = true;
  } else {
    processIncrementPress();
  }

  if (digitalRead(PIN_DECREMENT_BUTTON) == HIGH) {
    decrementArmed = true;
  } else {
    processDecrementPress();
  }
}

// ===== FUNCTIONS =====
bool probeOledAddress(uint8_t address) {
  Wire.beginTransmission(address);
  return Wire.endTransmission() == 0;
}

void writeOledCommand(uint8_t command) {
  Wire.beginTransmission(oledAddress);
  Wire.write(SSD1306_I2C_CONTROL_COMMAND);
  Wire.write(command);
  Wire.endTransmission();
}

void initializeOled() {
  static const uint8_t initCommands[] PROGMEM = {
    0xAE, // Display off
    0xD5, 0x80, // Clock divide
    0xA8, 0x3F, // Multiplex ratio
    0xD3, 0x00, // Display offset
    0x40, // Start line
    0x8D, 0x14, // Charge pump
    0x20, 0x00, // Horizontal addressing
    0xA1, // Segment remap
    0xC8, // COM scan direction
    0xDA, 0x12, // COM pins
    0x81, 0xCF, // Contrast
    0xD9, 0xF1, // Precharge
    0xDB, 0x40, // VCOM detect
    0xA4, // Display from RAM
    0xA6, // Normal display
    0xAF  // Display on
  };

  for (uint8_t i = 0; i < sizeof(initCommands); i++) {
    writeOledCommand(pgm_read_byte(&initCommands[i]));
  }

  clearFramebuffer();
  flushDisplayBuffer();
}

void clearFramebuffer() {
  memset(displayBuffer, 0, sizeof(displayBuffer));
}

void setDisplayPixel(int16_t x, int16_t y) {
  if (x < 0 || x >= OLED_WIDTH || y < 0 || y >= OLED_HEIGHT) {
    return;
  }
  const uint16_t index = static_cast<uint16_t>(y / 8) * OLED_WIDTH + x;
  displayBuffer[index] |= static_cast<uint8_t>(1 << (y % 8));
}

void fillDisplayRect(int16_t x, int16_t y, int16_t width, int16_t height) {
  for (int16_t row = 0; row < height; row++) {
    for (int16_t column = 0; column < width; column++) {
      setDisplayPixel(x + column, y + row);
    }
  }
}

void drawDigit(uint8_t digit, int16_t x, int16_t y, uint8_t scale) {
  for (uint8_t column = 0; column < 5; column++) {
    const uint8_t glyphColumn = pgm_read_byte(&DIGIT_FONT[digit][column]);
    for (uint8_t row = 0; row < 7; row++) {
      if (glyphColumn & static_cast<uint8_t>(1 << row)) {
        fillDisplayRect(x + column * scale, y + row * scale, scale, scale);
      }
    }
  }
}

void flushDisplayBuffer() {
  writeOledCommand(0x21); // Column start/end
  writeOledCommand(0);
  writeOledCommand(OLED_WIDTH - 1);
  writeOledCommand(0x22); // Page start/end
  writeOledCommand(0);
  writeOledCommand((OLED_HEIGHT / 8) - 1);

  for (uint8_t page = 0; page < OLED_HEIGHT / 8; page++) {
    for (uint8_t offset = 0; offset < OLED_WIDTH; offset += 16) {
      Wire.beginTransmission(oledAddress);
      Wire.write(SSD1306_I2C_CONTROL_DATA);
      for (uint8_t index = 0; index < 16; index++) {
        Wire.write(displayBuffer[page * OLED_WIDTH + offset + index]);
      }
      Wire.endTransmission();
    }
  }
}

bool waitIncrementStableLow() {
  const unsigned long start = millis();
  do {
    if (digitalRead(PIN_INCREMENT_BUTTON) != LOW) {
      return false;
    }
    delay(2);
  } while (millis() - start < DEBOUNCE_MS);
  return digitalRead(PIN_INCREMENT_BUTTON) == LOW;
}

bool waitDecrementStableLow() {
  const unsigned long start = millis();
  do {
    if (digitalRead(PIN_DECREMENT_BUTTON) != LOW) {
      return false;
    }
    delay(2);
  } while (millis() - start < DEBOUNCE_MS);
  return digitalRead(PIN_DECREMENT_BUTTON) == LOW;
}

bool processIncrementPress() {
  if (!incrementArmed || !waitIncrementStableLow()) {
    return false;
  }

  // Once accepted, latch this press until the button is seen released.
  incrementArmed = false;
  if (counter < ULONG_MAX) {
    counter++;
  }

  updateDisplayAndSerial();
  return true;
}

bool processDecrementPress() {
  if (!decrementArmed || !waitDecrementStableLow()) {
    return false;
  }

  // Once accepted, latch this press until the button is seen released.
  decrementArmed = false;
  if (counter > 0) {
    counter--;
  }

  updateDisplayAndSerial();
  return true;
}

void updateDisplayAndSerial() {
  if (oledOnline) {
    clearFramebuffer();

    uint8_t digits[10];
    uint8_t digitCount = 0;
    unsigned long value = counter;
    do {
      digits[digitCount++] = value % 10;
      value /= 10;
    } while (value != 0);

    const uint8_t glyphWidth = 20;
    const uint8_t spacing = 4;
    const uint16_t totalWidth = digitCount * glyphWidth +
      (digitCount > 1 ? (digitCount - 1) * spacing : 0);
    int16_t x = static_cast<int16_t>((OLED_WIDTH - totalWidth) / 2);
    const int16_t y = 22;

    for (int8_t index = digitCount - 1; index >= 0; index--) {
      drawDigit(digits[index], x, y, 4);
      x += glyphWidth + spacing;
    }

    flushDisplayBuffer();
  }

  Serial.println(counter);
}
