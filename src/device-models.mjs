/**
 * Curated Hardware Device Models with explicit datasheet citations.
 * Never guess voltage limits or GPIO legality from net names alone.
 */

export const DEVICE_MODELS = {
  'ESP32-S3': {
    modelId: 'ESP32-S3',
    partNumbers: [
      'ESP32-S3', 'ESP32-S3-MINI', 'ESP32-S3-MINI-1', 'ESP32-S3-MINI-1U',
      'ESP32-S3-WROOM-1', 'ESP32-S3-WROOM-1U', 'ESP32-S3-WROOM-2',
      'ESP32-S3FN8', 'ESP32-S3R8', 'ESP32-S3FH4R2'
    ],
    datasheetRef: 'Espressif ESP32-S3 Series Datasheet v1.9 §2.2 & §4.2 (GPIO22..25 reserved/not exposed for external user IO; VDD 3.0~3.6V, AbsMax 3.9V, IO <= VDD+0.3V)',
    vddRange: [3.0, 3.6],
    absMaxV: 3.9,
    ioOffsetV: 0.3,
    supplyPinNames: ['VDD3P3_RTC', 'VDD3P3_CPU', 'VDD3P3', '3V3', 'VDD', 'VCC'],
    fiveVoltTolerant: false,
    validGpios: new Set([
      ...Array.from({ length: 22 }, (_, i) => `IO${i}`),     // IO0..IO21
      ...Array.from({ length: 23 }, (_, i) => `IO${26 + i}`) // IO26..IO48
    ]),
    illegalGpios: {
      IO22: 'ESP32-S3 无对外 GPIO22（22..25 为内部 SPI Flash/PSRAM 占用的保留编号，仅 ESP32 经典款存在 IO22）',
      IO23: 'ESP32-S3 无对外 GPIO23（内部 SPI Flash 保留）',
      IO24: 'ESP32-S3 无对外 GPIO24（内部 SPI Flash 保留）',
      IO25: 'ESP32-S3 无对外 GPIO25（内部 SPI Flash 保留）'
    },
    inputOnlyGpios: new Set()
  },

  'ESP32': {
    modelId: 'ESP32',
    partNumbers: [
      'ESP32', 'ESP32-WROOM-32', 'ESP32-WROOM-32D', 'ESP32-WROOM-32E',
      'ESP32-WROOM-32U', 'ESP32-WROVER', 'ESP32-WROVER-E', 'ESP32-D0WD', 'ESP32-D0WDQ6'
    ],
    datasheetRef: 'Espressif ESP32 Series Datasheet v4.5 §2.2 & §5.1 (GPIO34..39 input-only; VDD 3.0~3.6V, AbsMax 3.9V, IO <= VDD+0.3V)',
    vddRange: [3.0, 3.6],
    absMaxV: 3.9,
    ioOffsetV: 0.3,
    supplyPinNames: ['VDD3P3', '3V3', 'VDD', 'VCC'],
    fiveVoltTolerant: false,
    validGpios: new Set([
      0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17, 18, 19,
      21, 22, 23, 25, 26, 27, 32, 33, 34, 35, 36, 39
    ].map((n) => `IO${n}`)),
    illegalGpios: {
      IO24: 'ESP32 芯片不存在 GPIO24',
      IO28: 'ESP32 芯片不存在 GPIO28',
      IO29: 'ESP32 芯片不存在 GPIO29',
      IO30: 'ESP32 芯片不存在 GPIO30',
      IO31: 'ESP32 芯片不存在 GPIO31'
    },
    inputOnlyGpios: new Set(['IO34', 'IO35', 'IO36', 'IO39'])
  },

  'BME280': {
    modelId: 'BME280',
    partNumbers: ['BME280', 'BME280_I2C'],
    datasheetRef: 'Bosch Sensortec BME280 Datasheet Rev 1.6 §1.2 Absolute Maximum Ratings (VDD/VDDIO 1.71~3.6V, Supply AbsMax 4.25V, Interface AbsMax VDDIO+0.3V, non-5V tolerant)',
    vddRange: [1.71, 3.6],
    absMaxV: 4.25,
    ioOffsetV: 0.3,
    hasSeparateIoSupply: true,
    ioSupplyPinNames: ['VDDIO'],
    supplyPinNames: ['VDDIO', 'VCC', 'VDD'],
    fiveVoltTolerant: false
  },

  'STM32F103C8T6': {
    modelId: 'STM32F103C8T6',
    partNumbers: ['STM32F103C8T6', 'STM32F103C8TX', 'STM32F103'],
    orderableRegex: /^STM32F103C8T[67X](?:[A-Z0-9-]*)$/,
    datasheetRef: 'ST STM32F103x8 Datasheet Rev 17 §5.2 (VDD 2.0~3.6V, Supply AbsMax 4.0V; FT pins AbsMax VDD+4.0V & operating <= 5.5V; standard IO <= VDD+0.3V)',
    vddRange: [2.0, 3.6],
    absMaxV: 4.0,
    ioOffsetV: 0.3,
    ftOffsetV: 4.0,
    ftHardAbsMaxV: 5.5,
    supplyPinNames: ['VDD', 'VDDA', 'VCC', '3V3'],
    fiveVoltTolerant: false,
    fiveVoltTolerantPins: new Set(['PB6', 'PB7', 'PB8', 'PB9', 'PA9', 'PA10'])
  },

  'RA6E2': {
    modelId: 'RA6E2',
    partNumbers: ['R7FA6E2', 'R7FA6E2BB3CFM', 'R7FA6E2BB3CNE#BA0', 'R7FA6E2BB', 'RA6E2'],
    orderableRegex: /^R7FA6E2[A-Z0-9#-]+$/,
    datasheetRef: 'Renesas RA6E2 Group User Manual / Datasheet §52.1 (VCC 2.7~3.6V, AbsMax 4.0V, IO <= VCC+0.3V)',
    vddRange: [2.7, 3.6],
    absMaxV: 4.0,
    ioOffsetV: 0.3,
    supplyPinNames: ['VCC', 'VCC_USB', 'AVCC0', 'VREFH0', 'VREFH'],
    fiveVoltTolerant: false
  },

  'W25Q128JV': {
    modelId: 'W25Q128JV',
    partNumbers: ['W25Q128JV', 'W25Q128JVSIQ', '25Q128JVSIQ', 'W25Q128JVSIM', 'W25Q128JVSSIQ'],
    datasheetRef: 'Winbond W25Q128JV Datasheet Rev H §10.1 (3V family, VCC 2.7~3.6V, Supply AbsMax 4.0V, IO <= VCC+0.4V)',
    vddRange: [2.7, 3.6],
    absMaxV: 4.0,
    ioOffsetV: 0.4,
    supplyPinNames: ['VCC', 'VDD'],
    fiveVoltTolerant: false
  },

  'W25Q128JW': {
    modelId: 'W25Q128JW',
    partNumbers: ['W25Q128JW', 'W25Q128JWSIQ', '25Q128JWSIQ'],
    datasheetRef: 'Winbond W25Q128JW Datasheet §10.1 (1.8V family, VCC 1.65~1.95V, Supply AbsMax 2.5V, IO <= VCC+0.4V)',
    vddRange: [1.65, 1.95],
    absMaxV: 2.5,
    ioOffsetV: 0.4,
    supplyPinNames: ['VCC', 'VDD'],
    fiveVoltTolerant: false
  }
};

export function resolveDeviceModel(identifier) {
  const q = String(identifier || '').trim().toUpperCase();
  if (!q) return null;
  if (DEVICE_MODELS[q]) return DEVICE_MODELS[q];
  for (const model of Object.values(DEVICE_MODELS)) {
    if (model.partNumbers.some((p) => p.toUpperCase() === q)) {
      return model;
    }
    if (model.orderableRegex && model.orderableRegex.test(q)) {
      return model;
    }
  }
  return null;
}

export function normalizeGpioToken(gpio) {
  const g = String(gpio || '').trim().toUpperCase();
  const mEsp = /^(?:GPIO_NUM_|GPIO|IO)(\d+)$/.exec(g);
  if (mEsp) return `IO${mEsp[1]}`;
  return g;
}

export function validateGpioOnModel(model, gpioToken) {
  if (!model || !model.validGpios) return { known: false };
  const norm = normalizeGpioToken(gpioToken);
  if (model.illegalGpios && model.illegalGpios[norm]) {
    return {
      known: true,
      legal: false,
      gpio: norm,
      reason: model.illegalGpios[norm],
      datasheetRef: model.datasheetRef
    };
  }
  if (!model.validGpios.has(norm)) {
    return {
      known: true,
      legal: false,
      gpio: norm,
      reason: `${model.modelId} 不支持或未定义合法外部 GPIO "${norm}"`,
      datasheetRef: model.datasheetRef
    };
  }
  return {
    known: true,
    legal: true,
    gpio: norm,
    inputOnly: model.inputOnlyGpios ? model.inputOnlyGpios.has(norm) : false,
    datasheetRef: model.datasheetRef
  };
}
