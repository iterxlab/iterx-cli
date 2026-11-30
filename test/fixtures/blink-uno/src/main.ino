// ===== INCLUDES =====

// ===== DEFINES =====
#define LED_PIN 13

// ===== GLOBALS =====

// ===== DECLARATIONS =====

// ===== SETUP =====
void setup() {
  pinMode(LED_PIN, OUTPUT);
}

// ===== LOOP =====
void loop() {
  digitalWrite(LED_PIN, HIGH);
  delay(500);
  digitalWrite(LED_PIN, LOW);
  delay(500);
}

// ===== FUNCTIONS =====
