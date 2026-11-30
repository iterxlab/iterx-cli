// ===== INCLUDES =====
#include <Arduino.h>

// ===== DEFINES =====
constexpr int LED_PIN = {{LED_PIN}}; // 板载 LED 与 LED1 红色通道
constexpr unsigned long BLINK_MS = 500; // 翻转间隔

// ===== GLOBALS =====
bool ledOn = false;
unsigned long lastToggle = 0;

// ===== DECLARATIONS =====

// ===== SETUP =====
void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  Serial.println("iterx:ready");
}

// ===== LOOP =====
void loop() {
  const unsigned long now = millis();
  if (now - lastToggle >= BLINK_MS) {
    lastToggle = now;
    ledOn = !ledOn;
    digitalWrite(LED_PIN, ledOn ? HIGH : LOW);
    Serial.println(ledOn ? "led:on" : "led:off");
  }
}

// ===== FUNCTIONS =====
