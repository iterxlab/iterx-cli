// ===== INCLUDES =====
#include <Wire.h>
#include <DHT.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// ===== DEFINES =====
constexpr int DHT_PIN = {{DHT_PIN}}; // DHT22 数据
constexpr int SDA_PIN = {{SDA_PIN}}; // OLED I2C SDA
constexpr int SCL_PIN = {{SCL_PIN}}; // OLED I2C SCL
constexpr uint8_t OLED_ADDR = 0x3C;
constexpr unsigned long READ_MS = 2000;

// ===== GLOBALS =====
DHT dht(DHT_PIN, DHT22);
Adafruit_SSD1306 display(128, 64, &Wire, -1);
unsigned long lastRead = 0;

// ===== DECLARATIONS =====
void showLine(const char *a, const char *b);

// ===== SETUP =====
void setup() {
  Serial.begin(115200);
  {{WIRE_BEGIN}}
  dht.begin();
  if (!display.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR)) {
    Serial.println("oled:missing");
  }
  showLine("iterx", "ready");
  Serial.println("iterx:ready");
}

// ===== LOOP =====
void loop() {
  const unsigned long now = millis();
  if (now - lastRead < READ_MS) return;
  lastRead = now;
  const float t = dht.readTemperature();
  const float h = dht.readHumidity();
  if (isnan(t) || isnan(h)) {
    Serial.println("dht:error");
    showLine("DHT", "error");
    return;
  }
  char a[16], b[16];
  snprintf(a, sizeof a, "%.1fC", t);
  snprintf(b, sizeof b, "%.0f%%", h);
  showLine(a, b);
  Serial.print("temp:");
  Serial.print(t);
  Serial.print(" hum:");
  Serial.println(h);
}

// ===== FUNCTIONS =====
void showLine(const char *a, const char *b) {
  display.clearDisplay();
  display.setTextSize(2);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 0);
  display.println(a);
  display.println(b);
  display.display();
}
