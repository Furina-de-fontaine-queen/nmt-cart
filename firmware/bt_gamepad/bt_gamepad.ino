// CUHK New Member Training Board V1.1 — 舵机 + 电磁阀(SOL2) 测试固件
// 用法：串口 115200 发送命令（换行结尾）：
//   ---- 舵机（PCA9685 @ 0x40）----
//   SCAN           —— I2C 总线扫描（PCA9685 / PCA9557 是否在线）
//   SET <ch> <deg> —— 设置舵机角度（0~180），如 SET 0 90
//   PWM <ch> <us>  —— 直接设置脉宽（500~2500us），如 PWM 0 1500
//   SWEEP <ch>     —— 让指定通道的舵机往复转动（0->180->0，共 2 次）
//   OFF <ch|ALL>   —— 关闭 PWM 输出
//   READ <ch>      —— 回读通道 PWM 寄存器
//   ---- SERVO2 状态控制（PCA9685 ch1 = 丝印 02 口）----
//   SV2 RESET      —— 状态1：复位（默认 90°）；已复位则不重写 PWM、不动作
//   SV2 CW         —— 状态2：顺时针旋转 90°；已在该状态则同上
//   SV2 STATUS     —— 当前位置 / 状态 / 标定角度 / 累计写 PWM 与 noop 次数
//   SV2 TEST       —— 幂等性自检 6 步（含 1.2 秒观察停留）
//   SV2 CAL RESET <deg> / SV2 CAL CW <deg> —— 标定两个状态的实际角度（NVS 保存）
//   SV2 OFFSET <deg>                   —— 两个状态同时平移（整体安装误差）
//   ---- SERVO3 状态控制（PCA9685 ch2 = 丝印 03 口）----
//   SV3 RESET      —— 状态1：复位（中位 65°，本机 03 口实测标定）；已复位则不重写 PWM、不动作
//   SV3 CW         —— 状态2：顺时针旋转 90°；已在该状态则同上
//   SV3 STATUS     —— 当前位置 / 状态 / 累计写 PWM 与 noop 次数
//   SV3 TEST       —— 幂等性自检 6 步（含 1.2 秒观察停留）
//   SV3 FLIP       —— 校准“顺时针”方向（保存到 NVS，重启后仍有效）
//   ---- 电磁阀（PCA9557 @ 0x18，SOL2 = P5）----
//   SOL ON         —— 电磁阀得电（P5 输出高电平，LED 亮、气杆动作）
//   SOL OFF        —— 电磁阀断电（P5 输出低电平）
//   SOL PULSE <ms> —— 得电保持指定毫秒后自动断电，如 SOL PULSE 800
//   SOL STATUS     —— 打印 PCA9557 方向/输出寄存器与引脚状态
//   SOL TEST       —— 自动循环 3 次：亮 1.5 秒 / 灭 1.5 秒
//   ---- 气杆 Demo（在 SOL2 上做“状态”语义，命令幂等）----
//   DEMO EXTEND    —— 命令气杆张开；若已张开则不写寄存器、不动作
//   DEMO RETRACT   —— 命令气杆收缩；若已收缩则同上
//   DEMO STATUS    —— 气杆状态 / PCA9557 寄存器 / 累计写寄存器与 noop 次数
//   DEMO TEST      —— 幂等性自检 6 步（含 1.5 秒观察停留）
//   DEMO SAFE      —— 安全位：断电释放（= RETRACT，气杆收缩/回原位）
//   ---- I2C 调试 ----
//   DUMP <addr> <reg> <n> —— 读取 I2C 设备寄存器（十六进制）
//   XR <addr> <reg>    —— 读取 I2C 设备单个寄存器
//   XW <addr> <reg> <v>—— 写 I2C 设备单个寄存器
//   XRP <addr>         —— 原始读（不设寄存器指针，PCF8574 风格）
//   XWP <addr> <v>     —— 原始写（直接写字节，PCF8574 风格）
//   HELP           —— 显示帮助
//
// 硬件说明：
//   舵机：PCA9685 通道 0~3（丝印 01~04），实际转动需电池主开关打开 + UBEC 供电
//   电磁阀：SOL2 接 PCA9557 的 P5，P5 高电平 -> ULN2803A 导通 -> 电磁阀得电
//           实测：得电(P5 高)=气杆张开/伸出；断电(P5 低)=弹簧复位/收缩（指示灯灭）
//           电磁阀需要 12V（电池主开关打开）；气杆动作还需要接 0.15~0.7MPa 气源

#include <Wire.h>
#include <Adafruit_PWMServoDriver.h>
#include <Preferences.h>
#include <BLE.h>

// ===================== 硬件配置（实测后如有出入请修改这里） =====================
constexpr uint8_t  PIN_SDA        = 21;     // ESP32 默认 SDA
constexpr uint8_t  PIN_SCL        = 22;     // ESP32 默认 SCL
constexpr uint8_t  PCA9685_ADDR   = 0x40;   // 舵机驱动
constexpr uint16_t SERVO_MIN_US   = 500;    // 0° 对应脉宽
constexpr uint16_t SERVO_MID_US   = 1500;   // 90° 对应脉宽
constexpr uint16_t SERVO_MAX_US   = 2500;   // 180° 对应脉宽
constexpr uint8_t  SERVO_CHANNELS = 4;      // 底板丝印 01-04 共 4 路

// ---- SERVO2（丝印 02 口 = PCA9685 ch1）状态控制 ----
constexpr uint8_t  SV2_CH        = 1;    // 02 口 -> ch1
constexpr int      SV2_RESET_DEG = 90;   // 状态1 复位的默认角度（可被 SV2 CAL 覆盖，NVS 保存）
constexpr int      SV2_ROT_DEG   = 90;   // 状态2 默认 = 从复位顺时针旋转 90°（可被 SV2 CAL 覆盖）

constexpr uint8_t  SV2_UNKNOWN_ST = 0;
constexpr uint8_t  SV2_RESET_ST   = 1;
constexpr uint8_t  SV2_ROTATED_ST = 2;

uint8_t  sv2State      = SV2_UNKNOWN_ST;
uint32_t sv2Writes     = 0;
uint32_t sv2Noops      = 0;
// 标定后的两个状态的实际 PWM 角度（出厂默认 90° / 180°；SV2 CAL 可改，存 NVS "servo2" 的 rdeg/cdeg）
int      sv2DegReset   = SV2_RESET_DEG;
int      sv2DegCW      = SV2_RESET_DEG + SV2_ROT_DEG;
Preferences sv2Prefs;

// ---- SERVO3（丝印 03 口 = PCA9685 ch2）状态控制 ----
constexpr uint8_t  SV3_CH        = 2;    // 03 口 -> ch2
constexpr int      SV3_RESET_DEG = 65;   // 状态1 复位 = 中位 65°（本机 03 口实测标定，机械偏差约 −25°；2026-11-23）
constexpr int      SV3_ROT_DEG   = 90;   // 状态2 = 从复位顺时针旋转 90°（→155°）

constexpr uint8_t  SV3_UNKNOWN_ST = 0;
constexpr uint8_t  SV3_RESET_ST   = 1;
constexpr uint8_t  SV3_ROTATED_ST = 2;

uint8_t  sv3State      = SV3_UNKNOWN_ST;
uint32_t sv3Writes     = 0;
uint32_t sv3Noops      = 0;
bool     sv3CwPositive = true;    // 顺时针 = 角度增大；SV3 FLIP 校准（NVS 持久化）
Preferences sv3Prefs;

// ---- 电磁阀 SOL2：PCA9557 8 位 I2C IO 扩展（实测确认） ----
constexpr uint8_t  PCA9557_ADDR   = 0x18;   // PCA9557 默认地址（A0-A2 全低）
constexpr uint8_t  SOL2_BIT       = 5;      // SOL2 接在 P5
constexpr uint8_t  SOL2_MASK      = (uint8_t)(1 << SOL2_BIT);          // 0x20
constexpr uint8_t  SOL2_CONFIG    = (uint8_t)(0xFF & ~SOL2_MASK);      // 0xDF：仅 P5 输出
constexpr uint8_t  SOL2_IDLE_OUT  = 0x00;   // 输出寄存器初值（全部低 = 断电 = 气杆收缩/原位）

// PCA9557 寄存器
constexpr uint8_t PCA9557_REG_INPUT  = 0x00;  // 输入口（只读，读引脚实际电平）
constexpr uint8_t PCA9557_REG_OUTPUT = 0x01;  // 输出口
constexpr uint8_t PCA9557_REG_POL    = 0x02;  // 极性反转（1=反转）
constexpr uint8_t PCA9557_REG_CONFIG = 0x03;  // 方向（1=输入，0=输出）
// ============================================================================

Adafruit_PWMServoDriver pwm = Adafruit_PWMServoDriver(PCA9685_ADDR);

bool pcaOnline = false;
bool solReady  = false;
uint8_t solOut = SOL2_IDLE_OUT;   // 输出寄存器缓存（避免误改其它位）

void setAngleQuiet(uint8_t ch, int deg);  // 前置声明

// ---------------- 基础 I2C 辅助 ----------------
bool i2cPresent(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

bool i2cWriteReg(uint8_t addr, uint8_t reg, uint8_t val) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  Wire.write(val);
  return Wire.endTransmission() == 0;
}

uint8_t i2cReadReg(uint8_t addr, uint8_t reg) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) return 0xFF;
  Wire.requestFrom((int)addr, 1);
  return Wire.available() ? Wire.read() : 0xFF;
}

// ---------------- 电磁阀 SOL2（PCA9557 P5） ----------------
bool solInit() {
  if (!i2cPresent(PCA9557_ADDR)) { solReady = false; return false; }
  // 极性归零：保证输入口回读 = 引脚真实电平（本板曾出现 0xF0 残留，会误导回读）
  if (!i2cWriteReg(PCA9557_ADDR, PCA9557_REG_POL, 0x00)) { solReady = false; return false; }
  if (!i2cWriteReg(PCA9557_ADDR, PCA9557_REG_CONFIG, SOL2_CONFIG)) { solReady = false; return false; }
  if (!i2cWriteReg(PCA9557_ADDR, PCA9557_REG_OUTPUT, SOL2_IDLE_OUT)) { solReady = false; return false; }
  solOut = SOL2_IDLE_OUT;
  solReady = true;
  return true;
}

// 掉电/总线异常后自动重新初始化
bool ensureSol() {
  if (!solReady) return solInit();
  if (!i2cPresent(PCA9557_ADDR)) return solInit();
  // 电池重新上电后 PCA9557 会恢复默认：P5 变回输入（方向寄存器 bit5=1），
  // 此时写输出寄存器不会驱动阀 —— 必须重新初始化。
  uint8_t cfg = i2cReadReg(PCA9557_ADDR, PCA9557_REG_CONFIG);
  if (cfg == 0xFF || (cfg & SOL2_MASK)) return solInit();
  return true;
}

bool solSet(bool on) {
  if (!ensureSol()) return false;
  uint8_t v = on ? (uint8_t)(solOut | SOL2_MASK) : (uint8_t)(solOut & ~SOL2_MASK);
  if (!i2cWriteReg(PCA9557_ADDR, PCA9557_REG_OUTPUT, v)) return false;
  solOut = v;
  return true;
}

// 回读真实引脚电平 P5 是否为高
bool solPinHigh() {
  uint8_t in = i2cReadReg(PCA9557_ADDR, PCA9557_REG_INPUT);
  return (in & SOL2_MASK) != 0;
}

void solStatus() {
  bool live = i2cPresent(PCA9557_ADDR);
  Serial.printf("PCA9557 0x%02X %s\n", PCA9557_ADDR, live ? "在线" : "不在线（检查底板供电）");
  if (!live) { Serial.println("  寄存器无法读取 —— 请打开电池主开关后重试"); return; }
  uint8_t cfg = i2cReadReg(PCA9557_ADDR, PCA9557_REG_CONFIG);
  uint8_t out = i2cReadReg(PCA9557_ADDR, PCA9557_REG_OUTPUT);
  uint8_t in  = i2cReadReg(PCA9557_ADDR, PCA9557_REG_INPUT);
  uint8_t pol = i2cReadReg(PCA9557_ADDR, PCA9557_REG_POL);
  Serial.printf("  方向 0x03=0x%02X  输出 0x01=0x%02X  输入 0x00=0x%02X  极性 0x02=0x%02X\n",
                cfg, out, in, pol);
  Serial.printf("  SOL2(P%d) 引脚 = %s —— 电磁阀%s\n", SOL2_BIT,
                (in & SOL2_MASK) ? "高" : "低",
                (in & SOL2_MASK) ? "得电（LED 亮）" : "断电");
  Serial.printf("  提示：气杆实际动作需要电池开关打开（12V）且有压缩空气\n");
}

// ===================== 气杆 Demo（在 SOL2 之上做“状态”语义） =====================
// 物理映射（本板实测，2026-11-20 16:02 修正）：
//   电磁阀得电(P5 高) -> 气杆张开/伸出，指示灯亮              = ROD_EXTENDED
//   电磁阀断电(P5 低) -> 弹簧复位，气杆收缩/回原位，指示灯灭  = ROD_RETRACTED
// 若某天观察到的方向相反，把 SOL_HIGH_MEANS_EXTENDED 改成 false 即可。
// 注：用 uint8_t 常量而非 enum class，避免 Arduino 自动生成原型时“类型未声明”报错。
constexpr uint8_t ROD_UNKNOWN   = 0;
constexpr uint8_t ROD_EXTENDED  = 1;
constexpr uint8_t ROD_RETRACTED = 2;

// 实测：P5 高电平 = 电磁阀得电 = 气杆张开（伸出）
constexpr bool SOL_HIGH_MEANS_EXTENDED = true;

uint8_t  rodState  = ROD_UNKNOWN;
uint32_t rodWrites = 0;   // 真正改变输出寄存器的次数（用于证明“同状态命令不动作”）
uint32_t rodNoops  = 0;   // 状态已满足、未写寄存器的次数

const char* rodName(uint8_t s) {
  switch (s) {
    case ROD_EXTENDED:  return "张开";
    case ROD_RETRACTED: return "收缩";
    default:            return "未知";
  }
}

// 目标状态对应的 P5 电平：张开=高(得电)，收缩=低(断电)
bool rodWantHigh(uint8_t target) {
  bool extend = (target == ROD_EXTENDED);
  return SOL_HIGH_MEANS_EXTENDED ? extend : !extend;
}

// 由 P5 电平反推逻辑状态
uint8_t rodFromLevel(bool high) {
  bool extend = SOL_HIGH_MEANS_EXTENDED ? high : !high;
  return extend ? ROD_EXTENDED : ROD_RETRACTED;
}

// 当前芯片实际状态（以输出寄存器 bit5 为准）；ok 可传 nullptr
uint8_t rodReadChip(bool* ok) {
  if (ok) *ok = false;
  if (!i2cPresent(PCA9557_ADDR)) return ROD_UNKNOWN;
  uint8_t out = i2cReadReg(PCA9557_ADDR, PCA9557_REG_OUTPUT);
  if (out == 0xFF) return ROD_UNKNOWN;
  if (ok) *ok = true;
  return rodFromLevel((out & SOL2_MASK) != 0);
}

// 核心：把气杆“保持”在目标状态。已满足则不写寄存器（幂等）。
bool rodApply(uint8_t target) {
  if (target != ROD_EXTENDED && target != ROD_RETRACTED) return false;
  if (!ensureSol()) {
    Serial.println("错误：PCA9557(0x18) 不在线 —— 请先打开电池主开关（12V）");
    return false;
  }
  uint8_t out = i2cReadReg(PCA9557_ADDR, PCA9557_REG_OUTPUT);
  uint8_t in  = i2cReadReg(PCA9557_ADDR, PCA9557_REG_INPUT);
  if (out == 0xFF || in == 0xFF) { Serial.println("错误：PCA9557 寄存器读取失败"); return false; }

  bool wantHigh    = rodWantHigh(target);
  bool curHigh     = (out & SOL2_MASK) != 0;
  bool pinHigh     = (in  & SOL2_MASK) != 0;
  uint8_t desired  = (uint8_t)((out & (uint8_t)~SOL2_MASK) | (wantHigh ? SOL2_MASK : 0x00));

  Serial.printf("命令 [%s]：目标 P%d=%s\n", rodName(target), SOL2_BIT,
                wantHigh ? "高(得电)" : "低(断电)");

  // ---- 状态已经满足：不写寄存器，状态保持不变 ----
  if (curHigh == wantHigh) {
    rodNoops++;
    if (rodState != target) {
      rodState = target;
      Serial.printf("  (状态同步：芯片原本就是[%s]，沿用实际状态)\n", rodName(target));
    }
    Serial.printf("  => 已是[%s]，状态保持不变，未写寄存器（noop 累计 %lu / 写寄存器累计 %lu）\n",
                  rodName(target), (unsigned long)rodNoops, (unsigned long)rodWrites);
    if (pinHigh != wantHigh)
      Serial.printf("  [警告] 输出寄存器与引脚回读不一致（P%d=%s），检查 ULN2803A / 12V\n",
                    SOL2_BIT, pinHigh ? "高" : "低");
    return true;
  }

  // ---- 需要改变：写一次输出寄存器 ----
  if (!i2cWriteReg(PCA9557_ADDR, PCA9557_REG_OUTPUT, desired)) {
    Serial.println("错误：写 PCA9557 失败");
    return false;
  }
  solOut = desired;
  rodWrites++;
  rodState = target;

  uint8_t out2 = i2cReadReg(PCA9557_ADDR, PCA9557_REG_OUTPUT);
  uint8_t in2  = i2cReadReg(PCA9557_ADDR, PCA9557_REG_INPUT);
  bool pin2    = (in2 & SOL2_MASK) != 0;
  Serial.printf("  写 0x01: 0x%02X -> 0x%02X；回读 输出 0x%02X，引脚 P%d=%s\n",
                out, desired, out2, SOL2_BIT, pin2 ? "高" : "低");
  Serial.printf("  => 已执行[%s]：电磁阀%s，气杆应%s（写寄存器累计 %lu / noop 累计 %lu）\n",
                rodName(target), wantHigh ? "得电、指示灯亮" : "断电、指示灯灭",
                target == ROD_EXTENDED ? "张开（伸出）" : "收缩（回原位）",
                (unsigned long)rodWrites, (unsigned long)rodNoops);
  if (out2 != desired) Serial.println("  [警告] 输出寄存器回读与写入值不一致");
  if (pin2 != wantHigh)
    Serial.printf("  [警告] 引脚回读 P%d 与目标不一致，检查 12V 供电 / ULN2803A\n", SOL2_BIT);
  return true;
}

void rodStatus() {
  Serial.println("---- 气杆状态 ----");
  if (!i2cPresent(PCA9557_ADDR)) {
    Serial.printf("PCA9557 0x18 不在线（固件记录的逻辑状态：%s）\n", rodName(rodState));
    Serial.println("  请打开电池主开关（底板 12V/3.3V 由电池供电）后重试");
    return;
  }
  uint8_t cfg = i2cReadReg(PCA9557_ADDR, PCA9557_REG_CONFIG);
  if (cfg & SOL2_MASK) {
    // 芯片上电默认全输入（方向=0xFF），P5 不是输出 → 读到的是无效状态
    Serial.printf("检测到芯片未初始化（方向 0x03=0x%02X，P5 不是输出），按安全序列初始化...\n", cfg);
    solInit();
    rodState = ROD_RETRACTED;   // solInit 把输出寄存器写 0x00 = 断电 = 收缩/原位
    cfg = i2cReadReg(PCA9557_ADDR, PCA9557_REG_CONFIG);
  }
  uint8_t out = i2cReadReg(PCA9557_ADDR, PCA9557_REG_OUTPUT);
  uint8_t in  = i2cReadReg(PCA9557_ADDR, PCA9557_REG_INPUT);
  uint8_t pol = i2cReadReg(PCA9557_ADDR, PCA9557_REG_POL);
  bool pinHigh   = (in  & SOL2_MASK) != 0;
  bool outHigh   = (out & SOL2_MASK) != 0;
  bool consistent = (pinHigh == outHigh);
  uint8_t chipState = rodFromLevel(outHigh);

  Serial.printf("状态：%s\n", rodName(chipState));
  Serial.printf("  目标电平：P5=%s（电磁阀%s，指示灯%s）\n",
                outHigh ? "高" : "低",
                outHigh ? "得电" : "断电",
                outHigh ? "亮" : "灭");
  Serial.printf("  引脚回读：P5=%s%s\n", pinHigh ? "高" : "低",
                consistent ? "" : "  [警告：与目标电平不一致，检查 12V/ULN2803A/极性寄存器]");
  Serial.printf("  寄存器：方向 0x03=0x%02X  输出 0x01=0x%02X  输入 0x00=0x%02X  极性 0x02=0x%02X\n",
                cfg, out, in, pol);
  Serial.printf("  累计：写寄存器 %lu 次，状态已满足未动作 %lu 次\n",
                (unsigned long)rodWrites, (unsigned long)rodNoops);
  Serial.printf("  下一步：%s\n", chipState == ROD_RETRACTED
                ? "DEMO EXTEND  -> 气杆张开（得电/伸出）；DEMO RETRACT  -> 状态不变"
                : "DEMO RETRACT -> 气杆收缩（断电/回原位）；DEMO EXTEND   -> 状态不变");
  Serial.println("  提示：动作需电池主开关打开 + 0.15~0.7MPa 压缩空气");
}

// 自检：验证“同状态命令不动作”的幂等性，并给眼睛留出观察时间
void rodSelftest() {
  Serial.println("===== 气杆 Demo 自检（幂等状态机） =====");
  if (!ensureSol()) {
    Serial.println("[FAIL] PCA9557(0x18) 不在线 —— 打开电池主开关后重试");
    return;
  }
  const uint32_t DWELL = 1500;   // 动作后停留，方便观察气杆

  // 0) 先归位到张开（这一条可能真的动一次，不计入 6 步自检）
  bool okChip = false;
  if (rodReadChip(&okChip) != ROD_EXTENDED && okChip) rodApply(ROD_EXTENDED);
  delay(DWELL);

  struct Step { const char* desc; uint8_t target; bool expectWrite; };
  static const Step steps[6] = {
    {"在[张开]状态下命令[张开]", ROD_EXTENDED,  false},
    {"再次命令[张开]",           ROD_EXTENDED,  false},
    {"命令[收缩]",               ROD_RETRACTED, true },
    {"在[收缩]状态下命令[收缩]", ROD_RETRACTED, false},
    {"命令[张开]",               ROD_EXTENDED,  true },
    {"再次命令[张开]",           ROD_EXTENDED,  false},
  };

  int passes = 0;
  for (uint8_t i = 0; i < 6; i++) {
    uint32_t wBefore = rodWrites, nBefore = rodNoops;
    bool didWriteStep = false;
    Serial.printf("\n[%d/6] %s ...\n", i + 1, steps[i].desc);
    if (!rodApply(steps[i].target)) { Serial.println("  [FAIL] 命令执行失败"); break; }
    bool wrote  = (rodWrites > wBefore);
    bool nooped = (rodNoops  > nBefore);
    bool stateOk = (rodState == steps[i].target);
    bool stepOk = steps[i].expectWrite ? (wrote && !nooped) : (nooped && !wrote);
    stepOk = stepOk && stateOk;
    if (stepOk) {
      passes++;
      Serial.printf("  [OK] %s\n",
                    steps[i].expectWrite ? "按预期动作（写了一次寄存器）"
                                         : "按预期保持不变（未写寄存器）");
    } else {
      Serial.printf("  [FAIL] 期望%s；实际 writes+%u noops+%u state=%s\n",
                    steps[i].expectWrite ? "动作" : "不动作",
                    (unsigned)(rodWrites - wBefore), (unsigned)(rodNoops - nBefore),
                    rodName(rodState));
    }
    delay(steps[i].expectWrite ? DWELL : 300);
    (void)didWriteStep;
  }

  // 结束时回到安全状态（收缩/断电，电磁阀不再通电）
  bool okEnd = false;
  if (rodReadChip(&okEnd) != ROD_RETRACTED && okEnd) rodApply(ROD_RETRACTED);

  bool pass = (passes == 6);
  Serial.printf("\n===== 自检结果：%s（%d/6 步通过；累计写寄存器 %lu 次 / 状态不变 %lu 次）=====\n",
                pass ? "PASS" : "FAIL", passes,
                (unsigned long)rodWrites, (unsigned long)rodNoops);
  Serial.println(pass ? "  幂等性正确：重复命令同状态不会改变输出。"
                      : "  幂等性异常：请把上面的 FAIL 行发给维护者。");
  Serial.println("  观察点：第 3 步气杆收缩(灯灭)，第 5 步张开(灯亮)；第 1/2/4/6 步不应有任何动作。");
  Serial.println("  结束时已回到[收缩]安全状态（电磁阀断电，气杆回原位）。");
}

// ---------------- 舵机（PCA9685） ----------------
bool pcaLive() {
  return i2cPresent(PCA9685_ADDR);
}

bool pcaReady = false;
bool ensurePca() {
  if (!pcaLive()) return false;
  if (!pcaReady || !(i2cReadReg(PCA9685_ADDR, 0x00) & 0x20)) {
    pcaReady = pwm.begin();
    if (pcaReady) pwm.setPWMFreq(50);
  }
  return pcaReady;
}

uint8_t readReg(uint8_t reg) {
  return i2cReadReg(PCA9685_ADDR, reg);
}

// 脉宽(微秒) -> PCA9685 的 12 位计数
uint16_t usToTicks(uint16_t us) {
  return (uint32_t)us * 4096 / 20000;
}

void i2cScan() {
  Serial.println("---- I2C 扫描 (SDA=21, SCL=22) ----");
  int found = 0;
  for (uint8_t addr = 1; addr < 127; addr++) {
    if (i2cPresent(addr)) {
      Serial.printf("  发现设备 @ 0x%02X", addr);
      if (addr == PCA9685_ADDR) Serial.print("  <== PCA9685 舵机驱动");
      if (addr == PCA9557_ADDR) Serial.print("  <== PCA9557 电磁阀 IO 扩展");
      Serial.println();
      found++;
    }
  }
  if (found == 0) Serial.println("  (未发现任何 I2C 设备 —— 若芯片失联，请检查底板供电)");
  Serial.printf("扫描完成，共 %d 个设备%s\n\n", found, pcaOnline ? "" : "，PCA9685 不在线！");
}

void setAngle(uint8_t ch, float deg) {
  if (!ensurePca()) { Serial.println("错误：PCA9685 不在线"); return; }
  if (deg < 0) deg = 0;
  if (deg > 180) deg = 180;
  uint16_t us = SERVO_MIN_US + (uint16_t)((SERVO_MAX_US - SERVO_MIN_US) * deg / 180.0f);
  pwm.setPWM(ch, 0, usToTicks(us));
  if (ch == SV3_CH) sv3State = SV3_UNKNOWN_ST;   // 底层命令动过 ch2 -> SERVO3 状态失效
  if (ch == SV2_CH) sv2State = SV2_UNKNOWN_ST;   // 底层命令动过 ch1 -> SERVO2 状态失效
  uint16_t offL = readReg(0x08 + 4 * ch);
  uint16_t offH = readReg(0x09 + 4 * ch) & 0x0F;
  uint16_t rb = (offH << 8) | offL;
  Serial.printf("通道 %d -> %d° (脉宽 %d us)%s\n", ch, (int)deg, us,
                rb == usToTicks(us) ? "" : "  [回读不一致!]");
}

void sweep(uint8_t ch) {
  if (!ensurePca()) { Serial.println("错误：PCA9685 不在线"); return; }
  Serial.printf("通道 %d 开始往复测试（0° <-> 180°）...\n", ch);
  for (int round = 0; round < 2; round++) {
    for (int deg = 0; deg <= 180; deg += 5)  { setAngleQuiet(ch, deg); delay(40); }
    for (int deg = 180; deg >= 0; deg -= 5)  { setAngleQuiet(ch, deg); delay(40); }
  }
  if (ch == SV2_CH) sv2State = SV2_UNKNOWN_ST;   // 扫动后 SERVO2 位置已不确定
  if (ch == SV3_CH) sv3State = SV3_UNKNOWN_ST;   // 扫动后 SERVO3 位置已不确定
  Serial.printf("通道 %d 测试完成\n", ch);
}

void setAngleQuiet(uint8_t ch, int deg) {
  uint16_t us = SERVO_MIN_US + (uint16_t)((SERVO_MAX_US - SERVO_MIN_US) * deg / 180);
  pwm.setPWM(ch, 0, usToTicks(us));
}

// ===================== SERVO3 状态控制（PCA9685 ch2 / 丝印 03 口） =====================
// 与气杆 Demo 同构：命令表达“目标状态”，已满足则不重写 PWM（幂等）；PWM 持续输出=保持位置。

uint16_t angleToUs(int deg) {
  if (deg < 0) deg = 0;
  if (deg > 180) deg = 180;
  return SERVO_MIN_US + (uint16_t)((SERVO_MAX_US - SERVO_MIN_US) * deg / 180);
}

int sv3AngleOf(uint8_t st) {
  if (st == SV3_ROTATED_ST) {
    int a = SV3_RESET_DEG + (sv3CwPositive ? SV3_ROT_DEG : -SV3_ROT_DEG);
    if (a < 0) a = 0;
    if (a > 180) a = 180;
    return a;
  }
  return SV3_RESET_DEG;
}

const char* sv3Name(uint8_t st) {
  switch (st) {
    case SV3_RESET_ST:   return "状态1 复位";
    case SV3_ROTATED_ST: return "状态2 顺时针90°";
    default:             return "未知";
  }
}

// 读 PCA9685 ch2 的 OFF 寄存器（12 位 ticks）
uint16_t sv3ReadTicks() {
  uint16_t offL = readReg(0x08 + 4 * SV3_CH);
  uint16_t offH = readReg(0x09 + 4 * SV3_CH) & 0x0F;
  return (offH << 8) | offL;
}

// 从 NVS 读取方向标定（默认顺时针=角度增大）
void sv3LoadCal() {
  sv3Prefs.begin("servo3", true);
  sv3CwPositive = sv3Prefs.getBool("cwpos", true);
  sv3Prefs.end();
}

void sv3SaveCal() {
  sv3Prefs.begin("servo3", false);
  sv3Prefs.putBool("cwpos", sv3CwPositive);
  sv3Prefs.end();
}

// 核心：把 SERVO3 保持在目标状态。已满足则不重写 PWM（幂等）。
bool sv3Apply(uint8_t target) {
  if (target != SV3_RESET_ST && target != SV3_ROTATED_ST) return false;
  if (!ensurePca()) {
    Serial.println("错误：PCA9685(0x40) 不在线 —— 请先打开电池主开关（舵机 UBEC 供电）");
    return false;
  }
  int deg      = sv3AngleOf(target);
  uint16_t us  = angleToUs(deg);
  uint16_t tgt = usToTicks(us);
  uint16_t cur = sv3ReadTicks();

  Serial.printf("SERVO3 命令 [%s]：目标 %d°，脉宽 %d us（ticks %u）\n",
                sv3Name(target), deg, us, tgt);

  // ---- 已在目标位置：不重写 PWM，状态保持不变 ----
  if (cur == tgt) {
    sv3Noops++;
    if (sv3State != target) {
      sv3State = target;
      Serial.printf("  (状态同步：PCA9685 寄存器原本就是[%s])\n", sv3Name(target));
    }
    Serial.printf("  => 已是[%s]，保持不动（未重写 PWM；noop 累计 %lu / 写入累计 %lu）\n",
                  sv3Name(target), (unsigned long)sv3Noops, (unsigned long)sv3Writes);
    return true;
  }

  // ---- 需要切换：写一次 PWM ----
  pwm.setPWM(SV3_CH, 0, tgt);
  sv3Writes++;
  sv3State = target;
  uint16_t rb = sv3ReadTicks();
  Serial.printf("  PWM ch%u: OFF %u -> %u ticks；回读 %u%s\n", SV3_CH, cur, tgt, rb,
                rb == tgt ? "" : "  [回读不一致!]");
  Serial.printf("  => 已切换到[%s]：%d°，舵机应转动并保持在该位置\n", sv3Name(target), deg);
  if (rb != tgt) Serial.println("  [警告] 回读与写入不一致，检查 PCA9685 供电 / 舵机供电");
  return true;
}

void sv3Status() {
  Serial.println("---- SERVO3 状态（PCA9685 ch2 / 底板丝印 03 口）----");
  if (!pcaLive()) {
    Serial.println("PCA9685(0x40) 不在线 —— 请打开电池主开关后重试");
    return;
  }
  uint16_t cur = sv3ReadTicks();
  if (cur == 0) {
    Serial.println("状态：未知（该通道当前无 PWM 输出，舵机无保持力）");
  } else {
    uint8_t st = (sv3State == SV3_ROTATED_ST) ? SV3_ROTATED_ST : SV3_RESET_ST;
    Serial.printf("状态：%s（%d°）\n", sv3Name(st), sv3AngleOf(st));
  }
  Serial.printf("  PWM ch%u: OFF ticks=%u（脉宽≈%u us）\n", SV3_CH, cur,
                (unsigned)((uint32_t)cur * 20000 / 4096));
  Serial.printf("  方向标定：顺时针=角度%s；复位 %d° → 旋转后 %d°\n",
                sv3CwPositive ? "增大" : "减小",
                SV3_RESET_DEG, sv3AngleOf(SV3_ROTATED_ST));
  Serial.printf("  累计：写 PWM %lu 次，状态已满足未动作 %lu 次\n",
                (unsigned long)sv3Writes, (unsigned long)sv3Noops);
  Serial.println("  下一步：SV3 RESET -> 状态1 复位；SV3 CW -> 状态2 顺时针90°");
  Serial.println("  提示：PWM 持续输出=保持位置（需电池供电）；方向不对可用 SV3 FLIP 校准");
}

void sv3Selftest() {
  Serial.println("===== SERVO3 状态自检（幂等） =====");
  if (!ensurePca()) {
    Serial.println("[FAIL] PCA9685(0x40) 不在线 —— 打开电池主开关后重试");
    return;
  }
  const uint32_t DWELL = 1200;   // 动作后停留，方便观察舵机

  // 0) 先归位到复位（这一条可能真的转一次，不计入 6 步）
  if (sv3ReadTicks() != usToTicks(angleToUs(SV3_RESET_DEG))) sv3Apply(SV3_RESET_ST);
  delay(DWELL);

  struct SStep { const char* desc; uint8_t target; bool expectWrite; };
  static const SStep steps[6] = {
    {"在[复位]状态下命令[复位]", SV3_RESET_ST,   false},
    {"再次命令[复位]",           SV3_RESET_ST,   false},
    {"命令[顺时针90°]",          SV3_ROTATED_ST, true },
    {"在[旋转]状态下命令[旋转]", SV3_ROTATED_ST, false},
    {"命令[复位]",               SV3_RESET_ST,   true },
    {"再次命令[复位]",           SV3_RESET_ST,   false},
  };

  int passes = 0;
  for (uint8_t i = 0; i < 6; i++) {
    uint32_t w0 = sv3Writes, n0 = sv3Noops;
    Serial.printf("\n[%d/6] %s ...\n", i + 1, steps[i].desc);
    if (!sv3Apply(steps[i].target)) { Serial.println("  [FAIL] 执行失败"); break; }
    bool wrote  = (sv3Writes > w0);
    bool nooped = (sv3Noops  > n0);
    bool ok = steps[i].expectWrite ? (wrote && !nooped) : (nooped && !wrote);
    ok = ok && (sv3State == steps[i].target);
    if (ok) {
      passes++;
      Serial.println("  [OK] 符合预期");
    } else {
      Serial.printf("  [FAIL] 期望%s；实际 writes+%u noops+%u\n",
                    steps[i].expectWrite ? "动作" : "不动作",
                    (unsigned)(sv3Writes - w0), (unsigned)(sv3Noops - n0));
    }
    delay(steps[i].expectWrite ? DWELL : 200);
  }

  // 结束回到复位
  if (sv3ReadTicks() != usToTicks(angleToUs(SV3_RESET_DEG))) sv3Apply(SV3_RESET_ST);

  bool pass = (passes == 6);
  Serial.printf("\n===== 自检结果：%s（%d/6 步通过；累计写 PWM %lu / 状态不变 %lu）=====\n",
                pass ? "PASS" : "FAIL", passes,
                (unsigned long)sv3Writes, (unsigned long)sv3Noops);
  Serial.println("  观察点：第 3 步顺时针转 90°；第 5 步转回复位；第 1/2/4/6 步不应有任何动作。");
  Serial.println("  结束时已回到[状态1 复位]。");
}

void sv3Help() {
  Serial.println("SERVO3 状态命令（PCA9685 ch2 = 丝印 03 口）：");
  Serial.printf("  SV3 RESET   -> 状态1：复位（%d° 中位；已复位则不动）\n", SV3_RESET_DEG);
  Serial.printf("  SV3 CW      -> 状态2：顺时针旋转 %d°（→%d°；已在该状态则不动）\n",
                SV3_ROT_DEG, sv3AngleOf(SV3_ROTATED_ST));
  Serial.println("  SV3 STATUS  -> 当前位置 / 状态 / 累计计数");
  Serial.println("  SV3 TEST    -> 幂等性自检 6 步（含 1.2s 观察停留）");
  Serial.println("  SV3 FLIP    -> 校准‘顺时针’方向（保存到 NVS，重启后有效）");
  Serial.println("特性：命令表达目标状态；同状态重复命令不重写 PWM、不动作（幂等）；");
  Serial.println("      PWM 持续输出 = 保持位置（需电池开关打开给舵机供电）。");
}

void handleSv3Command(const String& cmd, int sp1) {
  String sub = (sp1 < 0) ? "" : cmd.substring(sp1 + 1);
  sub.trim();
  sub.toUpperCase();

  if (sub == "RESET" || sub == "HOME" || sub == "STATE1" || sub == "S1") { sv3Apply(SV3_RESET_ST);   return; }
  if (sub == "CW" || sub == "ROTATE" || sub == "STATE2" || sub == "S2")  { sv3Apply(SV3_ROTATED_ST); return; }
  if (sub == "STATUS" || sub == "S") { sv3Status();   return; }
  if (sub == "TEST" || sub == "SELFTEST") { sv3Selftest(); return; }
  if (sub == "FLIP") {
    sv3CwPositive = !sv3CwPositive;
    sv3SaveCal();
    Serial.printf("方向标定已保存：顺时针 = 角度%s\n", sv3CwPositive ? "增大" : "减小");
    Serial.println("  下一步：SV3 RESET 归位，再 SV3 CW 观察转向是否符合预期");
    return;
  }
  sv3Help();
}

// ===================== SERVO2 状态控制（PCA9685 ch1 / 丝印 02 口） =====================
// 与 SERVO3 同构：命令表达“目标状态”，已满足则不重写 PWM（幂等）；PWM 持续输出=保持位置。

int sv2AngleOf(uint8_t st) {
  int a = (st == SV2_ROTATED_ST) ? sv2DegCW : sv2DegReset;
  if (a < 0) a = 0;
  if (a > 180) a = 180;
  return a;
}

const char* sv2Name(uint8_t st) {
  switch (st) {
    case SV2_RESET_ST:   return "状态1 复位";
    case SV2_ROTATED_ST: return "状态2 顺时针90°";
    default:             return "未知";
  }
}

// 读 PCA9685 ch1 的 OFF 寄存器（12 位 ticks）
uint16_t sv2ReadTicks() {
  uint16_t offL = readReg(0x08 + 4 * SV2_CH);
  uint16_t offH = readReg(0x09 + 4 * SV2_CH) & 0x0F;
  return (offH << 8) | offL;
}

// 从 NVS 读取标定（rdeg = 复位角，cdeg = 旋转位角）；无记录时用出厂默认 90°/180°。
// 兼容旧版 "cwpos"（方向标定）：旧键存在且新键不存在时换算为绝对角度。
void sv2LoadCal() {
  sv2Prefs.begin("servo2", true);
  int  r     = sv2Prefs.getInt("rdeg", -1);   // -1 = 尚未标定过
  int  c     = sv2Prefs.getInt("cdeg", -1);
  bool oldCw = sv2Prefs.getBool("cwpos", true);
  sv2Prefs.end();
  if (r < 0 || c < 0) {   // 旧版只有 cwpos：换算成出厂角度
    r = SV2_RESET_DEG;
    c = oldCw ? (SV2_RESET_DEG + SV2_ROT_DEG) : (SV2_RESET_DEG - SV2_ROT_DEG);
  }
  sv2DegReset = constrain(r, 0, 180);
  sv2DegCW    = constrain(c, 0, 180);
}

void sv2SaveCal() {
  sv2Prefs.begin("servo2", false);
  sv2Prefs.putInt("rdeg", sv2DegReset);
  sv2Prefs.putInt("cdeg", sv2DegCW);
  sv2Prefs.end();
}

// 核心：把 SERVO2 保持在目标状态。已满足则不重写 PWM（幂等）。
bool sv2Apply(uint8_t target) {
  if (target != SV2_RESET_ST && target != SV2_ROTATED_ST) return false;
  if (!ensurePca()) {
    Serial.println("错误：PCA9685(0x40) 不在线 —— 请先打开电池主开关（舵机 UBEC 供电）");
    return false;
  }
  int deg      = sv2AngleOf(target);
  uint16_t us  = angleToUs(deg);
  uint16_t tgt = usToTicks(us);
  uint16_t cur = sv2ReadTicks();

  Serial.printf("SERVO2 命令 [%s]：目标 %d°，脉宽 %d us（ticks %u）\n",
                sv2Name(target), deg, us, tgt);

  // ---- 已在目标位置：不重写 PWM，状态保持不变 ----
  if (cur == tgt) {
    sv2Noops++;
    if (sv2State != target) {
      sv2State = target;
      Serial.printf("  (状态同步：PCA9685 寄存器原本就是[%s])\n", sv2Name(target));
    }
    Serial.printf("  => 已是[%s]，保持不动（未重写 PWM；noop 累计 %lu / 写入累计 %lu）\n",
                  sv2Name(target), (unsigned long)sv2Noops, (unsigned long)sv2Writes);
    return true;
  }

  // ---- 需要切换：写一次 PWM ----
  pwm.setPWM(SV2_CH, 0, tgt);
  sv2Writes++;
  sv2State = target;
  uint16_t rb = sv2ReadTicks();
  Serial.printf("  PWM ch%u: OFF %u -> %u ticks；回读 %u%s\n", SV2_CH, cur, tgt, rb,
                rb == tgt ? "" : "  [回读不一致!]");
  Serial.printf("  => 已切换到[%s]：%d°，舵机应转动并保持在该位置\n", sv2Name(target), deg);
  if (rb != tgt) Serial.println("  [警告] 回读与写入不一致，检查 PCA9685 供电 / 舵机供电");
  return true;
}

void sv2Status() {
  Serial.println("---- SERVO2 状态（PCA9685 ch1 / 底板丝印 02 口）----");
  if (!pcaLive()) {
    Serial.println("PCA9685(0x40) 不在线 —— 请打开电池主开关后重试");
    return;
  }
  uint16_t cur = sv2ReadTicks();
  if (cur == 0) {
    Serial.println("状态：未知（该通道当前无 PWM 输出，舵机无保持力）");
  } else {
    uint8_t st = (sv2State == SV2_ROTATED_ST) ? SV2_ROTATED_ST : SV2_RESET_ST;
    Serial.printf("状态：%s（%d°）\n", sv2Name(st), sv2AngleOf(st));
  }
  Serial.printf("  PWM ch%u: OFF ticks=%u（脉宽≈%u us）\n", SV2_CH, cur,
                (unsigned)((uint32_t)cur * 20000 / 4096));
  Serial.printf("  标定角度：复位 %d° → 旋转位 %d°（跨度 %+d°）\n",
                sv2DegReset, sv2DegCW, sv2DegCW - sv2DegReset);
  Serial.printf("  累计：写 PWM %lu 次，状态已满足未动作 %lu 次\n",
                (unsigned long)sv2Writes, (unsigned long)sv2Noops);
  Serial.println("  下一步：SV2 RESET -> 状态1 复位；SV2 CW -> 状态2 顺时针90°");
  Serial.println("  标定：SV2 CAL RESET <deg> / SV2 CAL CW <deg>；整体偏移 SV2 OFFSET <deg>");
  Serial.println("  提示：PWM 持续输出=保持位置（需电池供电）");
}

void sv2Selftest() {
  Serial.println("===== SERVO2 状态自检（幂等） =====");
  if (!ensurePca()) {
    Serial.println("[FAIL] PCA9685(0x40) 不在线 —— 打开电池主开关后重试");
    return;
  }
  const uint32_t DWELL = 1200;   // 动作后停留，方便观察舵机

  // 0) 先归位到复位（这一条可能真的转一次，不计入 6 步）
  if (sv2ReadTicks() != usToTicks(angleToUs(sv2DegReset))) sv2Apply(SV2_RESET_ST);
  delay(DWELL);

  struct SStep2 { const char* desc; uint8_t target; bool expectWrite; };
  static const SStep2 steps[6] = {
    {"在[复位]状态下命令[复位]", SV2_RESET_ST,   false},
    {"再次命令[复位]",           SV2_RESET_ST,   false},
    {"命令[顺时针90°]",          SV2_ROTATED_ST, true },
    {"在[旋转]状态下命令[旋转]", SV2_ROTATED_ST, false},
    {"命令[复位]",               SV2_RESET_ST,   true },
    {"再次命令[复位]",           SV2_RESET_ST,   false},
  };

  int passes = 0;
  for (uint8_t i = 0; i < 6; i++) {
    uint32_t w0 = sv2Writes, n0 = sv2Noops;
    Serial.printf("\n[%d/6] %s ...\n", i + 1, steps[i].desc);
    if (!sv2Apply(steps[i].target)) { Serial.println("  [FAIL] 执行失败"); break; }
    bool wrote  = (sv2Writes > w0);
    bool nooped = (sv2Noops  > n0);
    bool ok = steps[i].expectWrite ? (wrote && !nooped) : (nooped && !wrote);
    ok = ok && (sv2State == steps[i].target);
    if (ok) {
      passes++;
      Serial.println("  [OK] 符合预期");
    } else {
      Serial.printf("  [FAIL] 期望%s；实际 writes+%u noops+%u\n",
                    steps[i].expectWrite ? "动作" : "不动作",
                    (unsigned)(sv2Writes - w0), (unsigned)(sv2Noops - n0));
    }
    delay(steps[i].expectWrite ? DWELL : 200);
  }

  // 结束回到复位
  if (sv2ReadTicks() != usToTicks(angleToUs(sv2DegReset))) sv2Apply(SV2_RESET_ST);

  bool pass = (passes == 6);
  Serial.printf("\n===== 自检结果：%s（%d/6 步通过；累计写 PWM %lu / 状态不变 %lu）=====\n",
                pass ? "PASS" : "FAIL", passes,
                (unsigned long)sv2Writes, (unsigned long)sv2Noops);
  Serial.println("  观察点：第 3 步顺时针转 90°；第 5 步转回复位；第 1/2/4/6 步不应有任何动作。");
  Serial.println("  结束时已回到[状态1 复位]。");
}

void sv2CalPrint() {
  Serial.printf("SERVO2 当前标定：复位 %d°（ticks %u），旋转位 %d°（ticks %u），跨度 %+d°\n",
                sv2DegReset, usToTicks(angleToUs(sv2DegReset)),
                sv2DegCW,    usToTicks(angleToUs(sv2DegCW)),
                sv2DegCW - sv2DegReset);
  Serial.println("  修改：SV2 CAL RESET <deg>  或  SV2 CAL CW <deg>（存 NVS，重启有效）");
  Serial.println("  整体平移：SV2 OFFSET <deg>（如 OFFSET -30 = 两个位置同时回调 30°）");
}

// SV2 CAL / SV2 OFFSET 解析：参数在 cmd 中第一个空格之后
void handleSv2Cal(const String& sub) {
  // sub 形如 "CAL" / "CAL RESET 85" / "CAL CW 175"
  String rest = sub.substring(3);   // 去掉 "CAL"
  rest.trim();
  rest.toUpperCase();
  if (rest.length() == 0 || rest == "SHOW") { sv2CalPrint(); return; }

  int sp = rest.indexOf(' ');
  String which  = (sp < 0) ? rest : rest.substring(0, sp);
  String degStr = (sp < 0) ? ""   : rest.substring(sp + 1);
  degStr.trim();
  if (degStr.length() == 0) {
    Serial.println("用法：SV2 CAL RESET <deg> | SV2 CAL CW <deg> | SV2 OFFSET <deg> | SV2 CAL");
    return;
  }
  int deg = degStr.toInt();
  if (deg < 0 || deg > 180) { Serial.println("角度范围 0~180（对应脉宽 500~2500us）"); return; }

  if (which == "RESET" || which == "HOME" || which == "S1") {
    sv2DegReset = deg;
  } else if (which == "CW" || which == "S2" || which == "ROT" || which == "ROTATE") {
    sv2DegCW = deg;
  } else {
    Serial.println("未知参数，例：SV2 CAL RESET 85");
    return;
  }
  sv2SaveCal();
  Serial.printf("标定已保存到 NVS（servo2）：复位 %d°，旋转位 %d°（跨度 %+d°）\n",
                sv2DegReset, sv2DegCW, sv2DegCW - sv2DegReset);

  // 立即应用到刚编辑的状态，便于目视确认
  sv2State = SV2_UNKNOWN_ST;
  sv2Apply((which == "RESET" || which == "HOME" || which == "S1") ? SV2_RESET_ST : SV2_ROTATED_ST);
}

void handleSv2Offset(const String& sub) {
  String rest = sub.substring(6);   // 去掉 "OFFSET"
  rest.trim();
  if (rest.length() == 0) {
    Serial.println("用法：SV2 OFFSET <deg>，如 SV2 OFFSET -30（两个状态同时平移 -30°）");
    return;
  }
  int delta = rest.toInt();
  if (delta < -180 || delta > 180) { Serial.println("偏移范围 -180~180"); return; }
  int r = sv2DegReset + delta;
  int c = sv2DegCW + delta;
  bool clamped = false;
  if (r < 0)   { r = 0;   clamped = true; }
  if (r > 180) { r = 180; clamped = true; }
  if (c < 0)   { c = 0;   clamped = true; }
  if (c > 180) { c = 180; clamped = true; }
  sv2DegReset = r;
  sv2DegCW    = c;
  sv2SaveCal();
  Serial.printf("整体偏移 %+d°：复位 %d°，旋转位 %d°（跨度 %+d°）%s\n",
                delta, sv2DegReset, sv2DegCW, sv2DegCW - sv2DegReset,
                clamped ? "  [已触及 0~180° 限位，偏移被截断！]" : "");
  if (clamped) Serial.println("  提示：若需要更大角度，已超出舵机行程，只能机械重装舵盘。");

  uint8_t prev = sv2State;
  sv2State = SV2_UNKNOWN_ST;
  sv2Apply(prev == SV2_ROTATED_ST ? SV2_ROTATED_ST : SV2_RESET_ST);
}

void sv2Help() {
  Serial.println("SERVO2 状态命令（PCA9685 ch1 = 丝印 02 口）：");
  Serial.println("  SV2 RESET   -> 状态1：复位（默认 90°；已到位则不写 PWM、不动作）");
  Serial.println("  SV2 CW      -> 状态2：顺时针旋转 90°（已在该状态则不动）");
  Serial.println("  SV2 STATUS  -> 位置 / 状态 / 标定角度 / 累计计数");
  Serial.println("  SV2 TEST    -> 幂等性自检 6 步（含 1.2s 观察停留）");
  Serial.println("  SV2 CAL     -> 查看当前标定角度");
  Serial.println("  SV2 CAL RESET <deg> -> 标定“复位”的实际角度（0~180，存 NVS）");
  Serial.println("  SV2 CAL CW <deg>    -> 标定“旋转位”的实际角度（0~180，存 NVS）");
  Serial.println("  SV2 OFFSET <deg>    -> 两个状态同时平移（快速标定整体安装误差）");
  Serial.println("特性：命令表达目标状态；同状态重复命令不重写 PWM、不动作（幂等）；");
  Serial.println("      PWM 持续输出 = 保持位置（需电池开关打开给舵机供电）。");
}

void handleSv2Command(const String& cmd, int sp1) {
  String sub = (sp1 < 0) ? "" : cmd.substring(sp1 + 1);
  sub.trim();
  sub.toUpperCase();

  if (sub == "RESET" || sub == "HOME" || sub == "STATE1" || sub == "S1") { sv2Apply(SV2_RESET_ST);   return; }
  if (sub == "CW" || sub == "ROTATE" || sub == "STATE2" || sub == "S2")  { sv2Apply(SV2_ROTATED_ST); return; }
  if (sub == "STATUS" || sub == "S") { sv2Status();   return; }
  if (sub == "TEST" || sub == "SELFTEST") { sv2Selftest(); return; }
  if (sub.startsWith("CAL")) { handleSv2Cal(sub); return; }
  if (sub.startsWith("OFFSET")) { handleSv2Offset(sub); return; }
  if (sub == "FLIP") {
    Serial.println("SV2 FLIP 已改为角度标定方式：请用 SV2 CAL RESET <deg> / SV2 CAL CW <deg> 直接设定位移。");
    return;
  }
  sv2Help();
}

void printHelp() {
  Serial.println("命令列表：");
  Serial.println("  SCAN            I2C 扫描（PCA9685/ PCA9557）");
  Serial.println("  SET <ch> <deg>  舵机角度 0~180，如 SET 0 90");
  Serial.println("  PWM <ch> <us>   舵机脉宽 500~2500us，如 PWM 0 1500");
  Serial.println("  SWEEP <ch>      舵机往复测试");
  Serial.println("  OFF <ch|ALL>    关闭 PWM");
  Serial.println("  READ <ch>       回读通道 PWM 寄存器");
  Serial.println("  SV2 RESET       状态1：复位（ch1/02 口；已到位则不动作）");
  Serial.println("  SV2 CW          状态2：顺时针旋转 90°（已在该状态则不动作）");
  Serial.println("  SV2 STATUS      位置 / 状态 / 标定角度 / 累计计数");
  Serial.println("  SV2 TEST        幂等性自检（6 步）");
  Serial.println("  SV2 CAL RESET/CW <deg>  标定两个状态的实际角度（NVS 保存）");
  Serial.println("  SV2 OFFSET <deg>        两个状态同时平移（整体安装误差）");
  Serial.println("  SV3 RESET       状态1：复位（ch2/03 口；已复位则不动作）");
  Serial.println("  SV3 CW          状态2：顺时针旋转 90°（已在该状态则不动作）");
  Serial.println("  SV3 STATUS      位置 / 状态 / 累计计数");
  Serial.println("  SV3 TEST        幂等性自检（6 步）");
  Serial.println("  SV3 FLIP        校准顺时针方向（NVS 保存）");
  Serial.println("  SOL ON          电磁阀 SOL2 得电（P5 高，LED 亮）");
  Serial.println("  SOL OFF         电磁阀 SOL2 断电（P5 低）");
  Serial.println("  SOL PULSE <ms>  电磁阀脉冲，如 SOL PULSE 800");
  Serial.println("  SOL STATUS      查看 PCA9557 寄存器与 SOL2 引脚状态");
  Serial.println("  SOL TEST        电磁阀自动循环测试（亮1.5s/灭1.5s ×3）");
  Serial.println("  DEMO EXTEND     气杆张开（得电、指示灯亮；已张开则不动作）");
  Serial.println("  DEMO RETRACT    气杆收缩（断电/弹簧复位、指示灯灭；已收缩则不动作）");
  Serial.println("  DEMO STATUS     气杆状态 / 寄存器 / 累计计数");
  Serial.println("  DEMO TEST       幂等性自检（6 步，含观察停留）");
  Serial.println("  DUMP <a> <r> <n> 读取 I2C 寄存器，如 DUMP 24 0 4");
  Serial.println("  XR <a> <r>     读单寄存器   XW <a> <r> <v> 写单寄存器");
  Serial.println("  XRP <a>        原始读       XWP <a> <v>    原始写");
  Serial.println("  HELP           显示本帮助");
}

void handleSolCommand(const String& cmd, int sp1) {
  String sub = (sp1 < 0) ? "" : cmd.substring(sp1 + 1);
  sub.trim();
  sub.toUpperCase();

  if (sub == "STATUS") { solStatus(); return; }

  if (sub == "ON" || sub == "OFF") {
    if (sub == "ON" && !i2cPresent(PCA9557_ADDR)) {
      Serial.println("错误：PCA9557 不在线（检查底板供电）");
      return;
    }
    if (sub == "ON" && !ensureSol()) { Serial.println("错误：SOL2 初始化失败"); return; }
    if (sub == "OFF" && !ensureSol()) { Serial.println("错误：SOL2 初始化失败"); return; }
    bool on = (sub == "ON");
    if (!solSet(on)) { Serial.println("错误：写 PCA9557 失败"); return; }
    rodState = on ? ROD_EXTENDED : ROD_RETRACTED;   // 让 DEMO 状态与底层命令保持一致
    Serial.printf("SOL2 -> %s（P%d %s）%s\n", on ? "得电" : "断电", SOL2_BIT,
                  on ? "高电平" : "低电平",
                  solPinHigh() == on ? "" : "  [引脚回读不一致!]");
    return;
  }

  if (sub.startsWith("PULSE")) {
    int ms = sub.length() > 5 ? sub.substring(6).toInt() : 500;
    if (ms < 50)    ms = 50;
    if (ms > 5000)  ms = 5000;
    if (!ensureSol()) { Serial.println("错误：SOL2 初始化失败"); return; }
    if (!solSet(true)) { Serial.println("错误：写 PCA9557 失败"); return; }
    Serial.printf("SOL2 脉冲 %d ms ...\n", ms);
    delay(ms);
    solSet(false);
    rodState = ROD_RETRACTED;
    Serial.println("SOL2 脉冲结束，已断电");
    return;
  }

  if (sub == "TEST") {
    if (!ensureSol()) { Serial.println("错误：SOL2 初始化失败"); return; }
    Serial.println("SOL2 循环测试：亮 1.5 秒 / 灭 1.5 秒，共 3 次");
    for (int i = 0; i < 3; i++) {
      solSet(true);  Serial.printf("  第 %d 次：得电\n", i + 1); delay(1500);
      solSet(false); Serial.printf("  第 %d 次：断电\n", i + 1); delay(1500);
    }
    Serial.println("SOL2 循环测试完成");
    rodState = ROD_RETRACTED;
    return;
  }

  Serial.println("用法：SOL ON | SOL OFF | SOL PULSE <ms> | SOL STATUS | SOL TEST");
}

// ---------------- 气杆 Demo 命令（状态语义，幂等） ----------------
void demoHelp() {
  Serial.println("气杆 Demo 命令（命令“状态”，不是“脉冲”）：");
  Serial.println("  DEMO EXTEND   -> 张开（电磁阀得电，指示灯亮；气杆伸出）");
  Serial.println("  DEMO RETRACT  -> 收缩（电磁阀断电，弹簧复位，指示灯灭）");
  Serial.println("  DEMO SAFE     -> 安全位：断电释放（气杆收缩/回原位）");
  Serial.println("  DEMO STATUS   -> 状态 / 寄存器 / 累计计数");
  Serial.println("  DEMO TEST     -> 幂等性自检（6 步，含 1.5s 观察停留）");
  Serial.println("特性：同状态重复命令不写寄存器、不动作（幂等）；");
  Serial.println("      改变状态只写一次输出寄存器；动作需电池 12V + 压缩空气。");
}

void handleDemoCommand(const String& cmd, int sp1) {
  String sub = (sp1 < 0) ? "" : cmd.substring(sp1 + 1);
  sub.trim();
  sub.toUpperCase();

  if (sub == "EXTEND" || sub == "EXT" || sub == "OUT" || sub == "OPEN") { rodApply(ROD_EXTENDED);  return; }
  if (sub == "RETRACT" || sub == "RET" || sub == "IN" || sub == "CLOSE") { rodApply(ROD_RETRACTED); return; }
  if (sub == "SAFE") { Serial.println("(安全位：断电释放，气杆收缩/回原位)"); rodApply(ROD_RETRACTED); return; }
  if (sub == "STATUS" || sub == "S") { rodStatus(); return; }
  if (sub == "TEST" || sub == "SELFTEST") { rodSelftest(); return; }
  demoHelp();
}

void handleCommand(String cmd) {
  cmd.trim();
  if (cmd.length() == 0) return;
  int sp1 = cmd.indexOf(' ');
  String op = (sp1 < 0) ? cmd : cmd.substring(0, sp1);
  op.toUpperCase();

  if (op == "HELP" || op == "?") { printHelp(); return; }
  if (op == "SCAN") { i2cScan(); return; }
  if (op == "SOL") { handleSolCommand(cmd, sp1); return; }
  if (op == "DEMO" || op == "ROD") { handleDemoCommand(cmd, sp1); return; }
  if (op == "SV3" || op == "SERVO3") { handleSv3Command(cmd, sp1); return; }
  if (op == "SV2" || op == "SERVO2") { handleSv2Command(cmd, sp1); return; }

  if (op == "SET" || op == "PWM") {
    int sp2 = cmd.indexOf(' ', sp1 + 1);
    if (sp2 < 0) { Serial.println("参数不足，例：SET 0 90"); return; }
    uint8_t ch  = cmd.substring(sp1 + 1, sp2).toInt();
    int     val = cmd.substring(sp2 + 1).toInt();
    if (ch >= 16) { Serial.println("通道号 0~15"); return; }
    if (op == "PWM") {
      if (!ensurePca()) { Serial.println("错误：PCA9685 不在线"); return; }
      if (val < 500 || val > 2500) { Serial.println("脉宽范围 500~2500us"); return; }
      pwm.setPWM(ch, 0, usToTicks(val));
      if (ch == SV3_CH) sv3State = SV3_UNKNOWN_ST;
      if (ch == SV2_CH) sv2State = SV2_UNKNOWN_ST;
      Serial.printf("通道 %d -> 脉宽 %d us\n", ch, val);
    } else {
      setAngle(ch, val);
    }
    return;
  }

  if (op == "SWEEP") {
    uint8_t ch = cmd.substring(sp1 + 1).toInt();
    if (ch >= 16) { Serial.println("通道号 0~15"); return; }
    sweep(ch);
    return;
  }

  if (op == "READ") {
    uint8_t ch = cmd.substring(sp1 + 1).toInt();
    if (ch >= 16) { Serial.println("通道号 0~15"); return; }
    if (!ensurePca()) { Serial.println("错误：PCA9685 不在线"); return; }
    uint16_t onL = readReg(0x06 + 4 * ch), onH = readReg(0x07 + 4 * ch) & 0x0F;
    uint16_t offL = readReg(0x08 + 4 * ch), offH = readReg(0x09 + 4 * ch) & 0x0F;
    Serial.printf("通道 %d 回读: ON=%u OFF=%u (ticks)\n", ch, (onH << 8) | onL, (offH << 8) | offL);
    return;
  }

  if (op == "OFF") {
    String arg = (sp1 < 0) ? "ALL" : cmd.substring(sp1 + 1);
    arg.toUpperCase();
    if (!ensurePca()) { Serial.println("错误：PCA9685 不在线"); return; }
    if (arg == "ALL") {
      for (uint8_t ch = 0; ch < SERVO_CHANNELS; ch++) pwm.setPWM(ch, 0, 0);
      sv3State = SV3_UNKNOWN_ST;
      Serial.println("已关闭全部 PWM");
    } else {
      uint8_t ch = arg.toInt();
      pwm.setPWM(ch, 0, 0);
      if (ch == SV3_CH) sv3State = SV3_UNKNOWN_ST;
      Serial.printf("已关闭通道 %d\n", ch);
    }
    return;
  }

  if (op == "DUMP") {
    // DUMP <addr十进制或0x> <reg> <数量>
    int sp2 = cmd.indexOf(' ', sp1 + 1);
    int sp3 = (sp2 < 0) ? -1 : cmd.indexOf(' ', sp2 + 1);
    if (sp3 < 0) { Serial.println("参数不足，例：DUMP 0x18 0 16"); return; }
    String aStr = cmd.substring(sp1 + 1, sp2);
    uint8_t addr = (uint8_t)(aStr.startsWith("0x") ? strtol(aStr.c_str(), NULL, 16) : aStr.toInt());
    uint8_t reg  = (uint8_t)cmd.substring(sp2 + 1, sp3).toInt();
    uint8_t n    = (uint8_t)cmd.substring(sp3 + 1).toInt();
    if (n == 0 || n > 64) n = 16;
    Wire.beginTransmission(addr);
    Wire.write(reg);
    if (Wire.endTransmission() != 0) { Serial.printf("设备 0x%02X 无响应\n", addr); return; }
    Wire.requestFrom((int)addr, (int)n);
    Serial.printf("设备 0x%02X 从寄存器 0x%02X 读取:\n  ", addr, reg);
    int cnt = 0;
    while (Wire.available() && cnt < n) {
      Serial.printf("%02X ", Wire.read());
      cnt++;
      if (cnt % 16 == 0) Serial.print("\n  ");
    }
    Serial.printf("\n共 %d 字节\n", cnt);
    return;
  }

  if (op == "XR" || op == "XW" || op == "XRP" || op == "XWP") {
    // 统一解析参数：XR/XRP 需要 addr[ reg]；XW/XWP 需要 addr reg val
    int sp2 = cmd.indexOf(' ', sp1 + 1);
    int sp3 = (sp2 < 0) ? -1 : cmd.indexOf(' ', sp2 + 1);
    String aStr = (sp2 < 0) ? cmd.substring(sp1 + 1) : cmd.substring(sp1 + 1, sp2);
    uint8_t addr = (uint8_t)(aStr.startsWith("0x") ? strtol(aStr.c_str(), NULL, 16) : aStr.toInt());
    uint8_t reg = 0, val = 0;
    if (sp2 >= 0) reg = (uint8_t)cmd.substring(sp2 + 1, sp3 < 0 ? cmd.length() : sp3).toInt();
    if (sp3 >= 0) val = (uint8_t)cmd.substring(sp3 + 1).toInt();

    if (op == "XRP") {           // 原始读：直接 requestFrom，不设指针
      Wire.requestFrom((int)addr, 1);
      if (Wire.available()) Serial.printf("0x%02X 原始读 -> 0x%02X\n", addr, Wire.read());
      else Serial.printf("0x%02X 原始读无响应\n", addr);
      return;
    }
    if (op == "XWP") {           // 原始写：写字节，不带寄存器地址
      Wire.beginTransmission(addr);
      Wire.write(val);
      uint8_t e = Wire.endTransmission();
      Serial.printf("0x%02X 原始写 0x%02X %s\n", addr, val, e == 0 ? "OK" : "失败");
      return;
    }
    if (op == "XR") {
      Wire.beginTransmission(addr);
      Wire.write(reg);
      if (Wire.endTransmission() != 0) { Serial.printf("0x%02X 无响应\n", addr); return; }
      Wire.requestFrom((int)addr, 1);
      if (Wire.available()) Serial.printf("0x%02X 寄存器 0x%02X -> 0x%02X\n", addr, reg, Wire.read());
      else Serial.printf("0x%02X 寄存器 0x%02X 读取失败\n", addr, reg);
      return;
    }
    // XW
    Wire.beginTransmission(addr);
    Wire.write(reg);
    Wire.write(val);
    uint8_t e = Wire.endTransmission();
    Serial.printf("0x%02X 寄存器 0x%02X <- 0x%02X %s\n", addr, reg, val, e == 0 ? "OK" : "失败");
    return;
  }

  Serial.println("未知命令，输入 HELP 查看帮助");
}


// =====================================================================
// BLE HID 手柄主机（BLE over GATT）—— 诊断阶段：扫描/连接/打印报告
// 说明：ESP32-WROOM-32 的蓝牙在芯片内部；此处只用 BLE（4.2）。
//       经典蓝牙(BT Classic)手柄（PS4/PS5/Switch Pro 等）不在此列，
//       若扫描不到，请把型号告诉维护者改用 Bluepad32 方案。
// =====================================================================
static const BLEUUID padHidSvcUUID((uint16_t)0x1812);   // HID Service
static const BLEUUID padReportCharUUID((uint16_t)0x2A4D); // HID Report
static const BLEUUID padReportMapUUID((uint16_t)0x2A4B);  // HID Report Map
static const BLEUUID padReportRefUUID((uint16_t)0x2908);  // Report Reference

BLEClient          padClient;
BTAddress          padTarget;
volatile bool      padFound        = false;
volatile bool      padConnected    = false;
volatile uint32_t  padReportCount  = 0;
bool               padBleReady     = false;

static void padPrintHex(const uint8_t *d, size_t n) {
  for (size_t i = 0; i < n; i++) Serial.printf("%02X ", d[i]);
}

static void padOnNotify(BLERemoteCharacteristic chr, const uint8_t *data, size_t len, BLESubscription kind) {
  (void)chr; (void)kind;
  padReportCount++;
  Serial.printf("[PAD] #%lu len=%u : ", (unsigned long)padReportCount, (unsigned)len);
  padPrintHex(data, len);
  Serial.println();
}

static bool padSubscribeHid(BLEClient &client) {
  BLERemoteService hidSvc = client.getService(padHidSvcUUID);
  if (!hidSvc) { Serial.println("[PAD] 未找到 HID 服务(0x1812)"); return false; }

  bool subscribed = false;
  auto chars = hidSvc.getCharacteristics();
  for (auto &chr : chars) {
    if (chr.getUUID() == padReportMapUUID) {
      String map = chr.readValue();
      Serial.printf("[PAD] Report Map (%u bytes): ", (unsigned)map.length());
      padPrintHex(reinterpret_cast<const uint8_t *>(map.c_str()), map.length());
      Serial.println();
      continue;
    }
    if (!(chr.getUUID() == padReportCharUUID) || !chr.canNotify()) continue;

    BLERemoteDescriptor ref = chr.getDescriptor(padReportRefUUID);
    if (ref) {
      String v = ref.readValue();
      if (v.length() >= 2) {
        Serial.printf("[PAD] report id=%u type=%u\n", (uint8_t)v[0], (uint8_t)v[1]);
        if ((uint8_t)v[1] != 1) continue;   // 1 = Input report
      }
    }
    if (chr.subscribe(BLESubscription::Notify, padOnNotify)) {
      Serial.printf("[PAD] 已订阅输入报告 handle=0x%04X\n", chr.getHandle());
      subscribed = true;
    }
  }
  return subscribed;
}

static void padStartScan(uint32_t ms) {
  BLEScan scan = BLE.getScan();
  scan.onResult([](const BLEAdvertisedDevice &dev) {
    const bool hid = dev.isAdvertisingService(padHidSvcUUID);
    // 只打印“有名字”或“HID 服务”的设备，便于识别手柄又不刷屏
    if (!hid && !dev.haveName()) return;
    Serial.printf("[PAD] BLE 设备 %s", dev.getAddress().toString().c_str());
    if (dev.haveName()) Serial.printf("  \"%s\"", dev.getName().c_str());
    if (dev.haveAppearance()) Serial.printf("  app=0x%04X", dev.getAppearance());
    Serial.printf("  RSSI=%d  HID=%s\n", (int)dev.getRSSI(), hid ? "YES" : "no");
    if (hid && !padFound) {
      padTarget = dev.getAddress();
      padFound = true;
      BLE.getScan().stop();
    }
  });
  scan.setActiveScan(true);
  scan.setInterval(100);
  scan.setWindow(99);
  Serial.printf("[PAD] 扫描 BLE 手柄 %lu ms（请让手柄进入蓝牙配对/广播模式）...\n", (unsigned long)ms);
  scan.start(ms);
}

static void padBegin() {
  BTStatus st = BLE.begin("CUHK-Pad-Host");
  if (!st) { Serial.printf("[PAD] BLE 初始化失败: %s\n", st.toString()); return; }

  BLESecurity sec = BLE.getSecurity();
  sec.setIOCapability(BLEIOCapability::NoInputNoOutput);   // Just Works
  sec.setAuthenticationMode(true, false, true);            // 绑定 + Secure Connections

  padClient = BLE.createClient();
  padClient.setMTU(185);
  padClient.onDisconnect([](BLEClient, const BLEConnInfo &, uint8_t reason) {
    Serial.printf("[PAD] 手柄断开 reason=0x%02X，稍后重新扫描\n", reason);
    padConnected = false;
  });

  padBleReady = true;
  padStartScan(8000);
  Serial.println("[PAD] 提示：BLE 手柄才可见；经典蓝牙手柄(PS4/PS5/Switch Pro)需另行处理");
}

static void padLoop() {
  if (!padBleReady) return;
  if (padFound && !padConnected) {
    padFound = false;
    Serial.printf("[PAD] 连接 %s ...\n", padTarget.toString().c_str());
    BTStatus st = padClient.connect(padTarget, 10000);
    if (!st) {
      Serial.printf("[PAD] 连接失败: %s\n", st.toString());
      padStartScan(8000);
    } else {
      padConnected = true;
      if (!padSubscribeHid(padClient)) {
        Serial.println("[PAD] 未找到可订阅的输入报告，断开");
        padClient.disconnect();
        padConnected = false;
      } else {
        Serial.println("[PAD] 手柄已连接：按键/摇杆将打印为原始报告（下一步据此做映射）");
      }
    }
  }
  static uint32_t lastScanMs = 0;
  if (padBleReady && !padConnected && !padFound && millis() - lastScanMs > 20000) {
    lastScanMs = millis();
    padStartScan(8000);
  }
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println();
  Serial.println("===== CUHK Training Board 舵机 + 电磁阀测试固件 =====");

  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(100000);
  sv3LoadCal();   // 读取 SERVO3 方向标定（NVS）
  sv2LoadCal();   // 读取 SERVO2 方向标定（NVS）

  pcaOnline = pwm.begin();
  if (pcaOnline) {
    pwm.setPWMFreq(50);          // 舵机标准 50Hz
    Serial.println("PCA9685 初始化成功 (0x40, 50Hz)");
    for (uint8_t ch = 0; ch < SERVO_CHANNELS; ch++) pwm.setPWM(ch, 0, 0);
  } else {
    Serial.println("PCA9685 初始化失败 —— 请检查底板供电（电池主开关）");
  }

  if (solInit()) {
    rodState = ROD_RETRACTED;   // 初始化把 P5 拉低 = 电磁阀断电 = 气杆收缩/原位
    Serial.println("PCA9557 初始化成功 (0x18) —— SOL2 接 P5，已置为断电状态（气杆收缩/原位）");
  } else {
    Serial.println("PCA9557 初始化失败 —— SOL/DEMO 命令将在供电恢复后自动重试");
  }

  i2cScan();
  Serial.println("SERVO3 状态控制就绪：SV3 RESET / SV3 CW / SV3 STATUS / SV3 TEST");
  Serial.println("SERVO2 状态控制就绪：SV2 RESET / SV2 CW / SV2 STATUS / SV2 TEST");
  padBegin();
  printHelp();
  Serial.println("就绪，请输入命令 >");
}

void loop() {
  static String buf;
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      handleCommand(buf);
      buf = "";
    } else if (buf.length() < 64) {
      buf += c;
    }
  }
  padLoop();
}
