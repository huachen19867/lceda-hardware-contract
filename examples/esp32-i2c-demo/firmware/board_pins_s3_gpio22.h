// 经典回归负例：ESP32-S3 芯片实际并无对外 GPIO22（22..25 为内部 Flash 占用）
// 旧版工具曾因原理图与固件同时写错 GPIO22 而假绿放行，新版依赖芯片模型精准拒绝！
// @mcu ESP32-S3-MINI-1
#ifndef BOARD_PINS_S3_GPIO22_H
#define BOARD_PINS_S3_GPIO22_H

#define I2C_SDA_PIN 21
#define I2C_SCL_PIN 22

#endif
