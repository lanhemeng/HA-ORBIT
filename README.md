<p align="center"><img src="custom_components/ha_orbit/brand/icon.png" width="88" alt="HA Orbit"></p>

# HA Orbit

Home Assistant 自定义集成：从 [CelesTrak](https://celestrak.org/) 获取卫星 TLE，用 SGP4 实时推算轨道，并渲染到一个 **按真实太阳位置照亮** 的 3D 地球上。

品牌图片位于 `custom_components/ha_orbit/brand/`：HA 2026.3+ 会自动读取 `icon.png` / `dark_logo.png` 等文件并在集成列表与设备页面显示，无需额外配置（早于此版本的 HA 仍显示占位图标）。

## 功能

- **真实光照 3D 地球**：NASA 白天影像 + 夜间城市灯光 + 海面镜面反射 + 大气辉光。太阳直射点由当前 UTC 时间计算（太阳赤纬 + 格林尼治恒星时），晨昏线随时间推移。
- **真实星空背景**：使用 Solar System Scope 的银河星空贴图按视线方向采样，拖拽视角或地球自由旋转时，星空都会跟着一起转动。
- **国界线与国家名称**：Natural Earth 1:110m 国界数据，地球表面绘制国界；放大后显示中文国名；追踪的航天器会显示星下点虚线与「xx上空」。
- **过去 / 未来轨道**：每个航天器显示当前弧段前后各一圈。过去的轨道细而淡，向未来逐渐变粗、变亮。
- **方向光子**：每颗航天器的轨道上只保留一个快速移动的光点，指示前进方向。
- **航天器光尾**：当前位置拖着一条沿轨道衰减的彗尾。
- **可配置航天器**：任意 NORAD CATNR，例如 ISS `25544`、天宫 `48274`。
- **自由视角 / 固定追踪**：拖拽旋转、滚轮缩放、双击复位；点击顶部标签可锁定某个航天器，相机自动跟随；回到自由视角后地球沿中轴缓慢自转。
- **device_tracker 标记**：把 HA 中的手机、车辆等位置显示在地球表面。
- **TLE API**：给 ESP32、电子墨水屏等其它智能硬件提供 TLE 接口，默认输出与 CelesTrak 完全一致的 3LE 文本。
- **传感器实体**：每个航天器一个高度传感器，附带经纬度、速度、周期、所在国家、TLE 等属性。

## 安装

### 方式一：HACS（推荐，支持一键更新）

1. HACS → 集成 → 右上角 ⋮ → **自定义仓库**。
2. 仓库地址填 `https://github.com/lanhemeng/HA-ORBIT`，类别选择 **Integration**，点击添加。
3. 在 HACS 中搜索 **HA Orbit** → 下载 → 重启 Home Assistant。

之后新版本会以 GitHub Release 的形式发布（标签 `vX.Y.Z`），HACS 会提示更新；也可以在 HACS 的 HA Orbit 页面点「更新信息」立即检查。

### 方式二：手动

将 `custom_components/ha_orbit` 整个目录复制到 Home Assistant 配置目录的 `custom_components/` 下，重启。

> 集成会自动通过 `pip` 安装依赖 `sgp4`。首次启动需要能访问 CelesTrak。

### 发布新版本（维护者）

```bash
# 同步修改三处版本号
#   custom_components/ha_orbit/manifest.json → version
#   custom_components/ha_orbit/const.py      → VERSION
#   custom_components/ha_orbit/www/ha-orbit-card.js → VERSION
git commit -am "release x.y.z"
git tag vx.y.z
git push && git push --tags
```

推送 `v*` 标签后，`.github/workflows/release.yml` 会自动创建对应的 GitHub Release，HACS 随即可以检测到更新。

## 配置

设置 → 设备与服务 → 添加集成 → **HA Orbit**。

| 选项 | 说明 | 默认 |
| --- | --- | --- |
| 航天器 | 每行一个：`名称|CATNR`、`名称,CATNR` 或只写 `CATNR` | `ISS (ZARYA)|25544`、`TIANHE (CSS)|48274` |
| 位置实体 | 选择 `device_tracker` / `person` / `zone` 实体，可多选 | 空 |
| 位置刷新间隔 | 传感器与卡片数据刷新秒数（10–600） | 30 |
| TLE 刷新间隔 | 从 CelesTrak 重新拉取 TLE 的小时数（1–72） | 6 |
| TLE 接口地址 | 自定义镜像或代理；留空使用 CelesTrak | 空 |
| TLE API 令牌 | 保护 `/api/ha_orbit/tle` 的访问令牌，留空则公开 | 空 |

之后可在“配置”按钮中随时修改。

### 自定义 TLE 源

`TLE 接口地址` 可以是：

- `https://celestrak.org/NORAD/elements/gp.php`（默认，自动附加 `?CATNR=...&FORMAT=TLE`）
- 带占位符的地址，例如 `https://mirror.example.com/tle/{catnr}.txt`，集成会把 `{catnr}` 替换为编号。

## 卡片

集成会自动把 `ha-orbit-card.js` 注入前端。若未自动出现，请在
**仪表盘 → 右上角 ⋮ → 资源 → 添加资源** 中填写：

```
/ha_orbit/ha-orbit-card.js
```

类型选择 **JavaScript 模块**。

### 添加卡片

```yaml
type: custom:ha-orbit-card
title: ORBIT
height: 460
lock: 25544            # 可选：初始锁定追踪的 CATNR 或名称片段
auto_rotate: true
night_lights: true
show_past: true
show_future: true
show_trackers: true
show_countries: true
satellites: []          # 可选：仅显示指定 CATNR/名称，留空显示全部
```

| 配置 | 说明 |
| --- | --- |
| `title` | 左上角标题 |
| `height` | 卡片高度（像素），默认 460 |
| `lock` | 初始追踪的航天器：CATNR 或名称关键字；留空为自由视角 |
| `auto_rotate` | 自由视角下地球是否沿中轴缓慢自转（约 5 分钟一圈） |
| `night_lights` | 是否显示夜间城市灯光 |
| `show_countries` | 是否绘制国界线与国名 |
| `satellites` | 仅显示这些航天器（CATNR 或名称），如 `[25544]` |
| `show_trackers` | 是否显示 device_tracker 标记 |

### 交互

- 拖拽：以当前视角为基准旋转地球——左右拖拽绕屏幕竖直轴转、上下拖拽绕屏幕水平轴俯仰，赤道平面始终水平，地球不会滚转（同时解除追踪锁定）
- 滚轮：缩放；放大到一定程度会显示中文国名
- 双击：复位视角
- 点击顶部卫星标签：固定追踪，相机自动跟随航天器，并画出星下点虚线与「xx上空」
- 点击「自由视角」：解除追踪，镜头自动回正（北极朝上），地球沿着自转轴缓慢旋转

卫星标签（卡片顶部按钮、地球上的名称、信息条）显示的是集成选项里配置的名称（`名称|CATNR` 中的「名称」），没有配置名称时才退回 TLE 里的目录名。

## 实体

每个航天器会创建一个设备与一个高度传感器：

- 状态：`高度 km`
- 属性：`latitude`、`longitude`、`speed_kms`、`sunlit`、`country`、`country_zh`、`country_code`、`period_min`、`tle_epoch`、`tle_line1`、`tle_line2`

实体 ID 形如 `sensor.iss_zarya_altitude`。

## TLE API

给其它硬件（ESP32、Arduino、电子价签、墨水屏等）使用：

```bash
# 与 CelesTrak 一致的 3LE 文本（名称 + 两行数据）
curl "http://homeassistant.local:8123/api/ha_orbit/tle"

# 单个航天器
curl "http://homeassistant.local:8123/api/ha_orbit/tle?catnr=25544"

# JSON，含当前星下点与所在国家
curl "http://homeassistant.local:8123/api/ha_orbit/tle?format=json"
```

默认的文本输出**原样转发** CelesTrak 的响应，不做重排或补空格，多个航天器之间以空行分隔，可直接喂给只认 3LE / TLE 两行格式的固件：

```
ISS (ZARYA)
1 25544U 98067A   25345.51877315  .00016717  00000-0  30466-3 0  9993
2 25544  51.6432 234.5678 0003214  92.1234 268.0123 15.50123456 123456
```

参数也兼容 CelesTrak 的写法，`?CATNR=25544&FORMAT=TLE` 与 `?catnr=25544&format=tle` 等价。

默认无需登录。若在集成选项中设置了令牌，则需要：

```bash
curl "http://homeassistant.local:8123/api/ha_orbit/tle?token=YOUR_TOKEN"
# 或者
curl -H "X-API-Key: YOUR_TOKEN" "http://homeassistant.local:8123/api/ha_orbit/tle"
```

JSON 返回示例：

```json
{
  "generated": 1765526400000,
  "generated_iso": "2026-12-12T08:00:00+00:00",
  "source": "https://celestrak.org/NORAD/elements/gp.php",
  "satellites": [
    {
      "catnr": 25544,
      "name": "ISS (ZARYA)",
      "tle": ["1 25544U ...", "2 25544 ..."],
      "epoch": "2026-12-12T07:00:00+00:00",
      "period_min": 92.903,
      "position": {
        "lat": -51.582,
        "lon": -170.535,
        "alt_km": 424.7,
        "speed_kms": 7.647,
        "sunlit": false,
        "country": null
      }
    }
  ]
}
```

> `/api/ha_orbit/data` 为卡片使用的完整快照（需要 Home Assistant 登录），包含轨道采样点、太阳方向、device_tracker 位置，供二次开发使用。

## 实现说明

- **TLE**：`sgp4` 纯 Python 传播器，来自 CelesTrak 的 GP 接口；原始响应文本会被保留，供 `/api/ha_orbit/tle` 原样转发。
- **TLE 兜底与缓存**：主接口不可达时自动改读 AMSAT 的 3LE 汇总文件；拉取成功的 TLE 会写入 `.storage/ha_orbit.tle.<entry_id>`，重启后即使断网也能继续显示轨道（日志会提示缓存已存在多少小时）。
- **坐标**：SGP4 输出 TEME → 用 GMST 转到地固系 → 转成卡片使用的 y-up 模型坐标。
- **光照**：太阳惯性方向（低精度解析式）→ 地固系，得到真实太阳直射点；着色器按 `dot(N, sun)` 计算晨昏线与夜面灯光。
- **轨道**：以 TLE 平均周期为基准，向前向后各采样 220 个点（各一圈）；卡片按时间插值，因此卫星和光子会平滑移动。
- **视角**：相机矩阵为 `Rx(pitch) · Ry(yaw)`；偏航先绕地球自转轴旋转，俯仰最后在相机坐标系里施加，因此左右拖拽就是绕屏幕竖直轴转地球、上下拖拽是俯仰，赤道平面始终保持水平（无滚转）。
- **自转**：自由视角下在模型坐标系里绕 Y 轴（地球自转轴）累加角度，等价于给偏航角加一个增量；地固系中的轨道、标记、国界一起旋转，太阳方向保持不变，因此晨昏线固定在惯性空间。
- **星空**：星空贴图与地球共用同一旋转矩阵，因此拖拽、锁定追踪、自由视角自转时，背景星空都与地球同步转动。
- **国界**：Natural Earth `ne_110m_admin_0_countries` 压缩成 `www/geo/countries.json`（约 160 KB，含中英文国名、国名标注点、按反子午线展开的经纬度环）；后端用射线法判断星下点所在国家，前端按同样数据绘制国界并显示国名。
- **纹理**：白天 `day.jpg`、夜景 `night.jpg`、海面掩膜 `ocean.png`、灯光辉光 `bloom.jpg`，提取自用户提供的 `地球·HD纹理3D模型.html`（NASA Blue Marble / Black Marble 素材）；星空 `stars.jpg` 来自 [Solar System Scope](https://www.solarsystemscope.com/textures/)（INOVE，CC BY 4.0，使用 8K 银河原图，约 1.9 MB）。

## 数据来源与许可

- 卫星 TLE：[CelesTrak](https://celestrak.org/) GP 接口；不可达时回退到 [AMSAT](https://www.amsat.org/tle/current/nasabare.txt) 的 TLE 汇总（覆盖约 95 颗在轨卫星）。
- 国界与国名：[Natural Earth](https://www.naturalearthdata.com/)（public domain）。
- 星空贴图：[Solar System Scope](https://www.solarsystemscope.com/textures/)，作者 INOVE，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。
- 地球昼夜纹理：NASA Visible Earth（Blue Marble / Black Marble）。

## 已知限制

- 需要浏览器支持 WebGL；不支持 WebGL 的环境会显示提示。
- CelesTrak 在部分网络环境不可达：集成会自动回退到 AMSAT 的 TLE 汇总，仍取不到的卫星每 5 分钟重试一次；也可配置镜像地址。
- 兜底文件只包含 AMSAT 收录的卫星（ISS、天宫等约 95 颗）；冷门卫星需主接口或自建镜像。
- 卡片资源体积：地球纹理约 1.0 MB，星空贴图约 1.9 MB，国界数据约 160 KB；首次加载稍慢，之后由浏览器缓存。
- 国界使用 1:110m 数据，微型岛屿与极小国家会缺失（例如图瓦卢、新加坡并入邻国多边形）。
- 轨道显示为地固系轨迹：过去/未来各一圈会因地球自转呈现轻微西移，这是正确的物理行为。
- TLE 本身决定了精度；长期不更新会逐渐漂移，集成默认每 6 小时刷新一次。

## 故障排查

- **设置失败，将重试: No TLE available…**：1.1.5 起设置不会因为拉不到 TLE 而中断，地球照常显示，只是暂时没有卫星。检查 HA 能否访问 `https://celestrak.org`；若被网络阻断，集成会自动改用 AMSAT 汇总源，也可在选项中填写镜像地址（如自建代理）。
- **卡片里没有卫星**：看 HA 日志中 `ha_orbit` 的 `Could not update TLE for …` / `No TLE received …`；确认所选卫星在数据源中存在（CelesTrak 用 CATNR，AMSAT 汇总只含约 95 颗常用卫星）。拿到过一次数据后，即使断网也会用缓存继续显示。
- **3D 地球空白**：确认浏览器支持 WebGL；检查资源是否加载（`/ha_orbit/ha-orbit-card.js`）。
- **没有自动出现卡片**：按上文手动添加资源。
- **没有变化**：修改选项后集成会自动重载；卡片每 20 秒拉取一次数据。

## License

MIT
