## What's new

**Kill Switch leak fix.** In earlier versions, the real IP could leak for a few seconds on every reconnect attempt (unstable network), when switching configs, changing settings or pressing *Reconnect now*: the VPN engine was stopped before its replacement was running. Now the running engine is never stopped while the Kill Switch protects you. A replacement comes up next to it on a second network interface first, and reconnect attempts keep the blocked tunnel in place.

- IPv6 is always captured. With IPv6 off it is blocked inside the tunnel. On macOS, IPv6 previously bypassed the VPN on networks that provide it.
- After an engine crash, the blocker starts right away and the app shows *Reconnecting* immediately.
- Disconnecting during a reconnect no longer leaves an engine running.

## Downloads

| Platform | File |
| --- | --- |
| Windows 10/11 (x64) | `AntiVPN-Setup-{{VERSION}}.exe` |
| macOS 12+ Apple Silicon (M1 and later) | `AntiVPN-{{VERSION}}-mac-arm64.dmg` |
| macOS 12+ Intel | `AntiVPN-{{VERSION}}-mac-x64.dmg` |

The `.zip` files are the same macOS app without the disk image.

## Install on Windows

1. Run `AntiVPN-Setup-{{VERSION}}.exe` and allow administrator permission (needed for the full-system VPN and Kill Switch).
2. If SmartScreen warns you, click **More info → Run anyway** (the installer is not code-signed yet).

## Install on macOS

1. Pick the right file: Apple menu → **About This Mac**. "Apple M…" → `arm64`, "Intel" → `x64`.
2. Open the `.dmg` and drag **Anti VPN** into **Applications**.
3. The app is not notarized by Apple yet, so run this once in **Terminal**:
   ```bash
   xattr -cr "/Applications/Anti VPN.app"
   ```
   (Or open it once, then **System Settings → Privacy & Security → Open Anyway**.)
4. Open Anti VPN, add a config and connect. The first time, click **Grant permission** and enter your Mac password. This is needed once so the VPN can route all traffic.

---

## تغییرات این نسخه

**رفع نشت کیل‌سوییچ:** در نسخه‌های قبلی، در هر تلاش برای اتصال دوباره (مثلاً وقتی نت ناپایدار است)، موقع عوض کردن کانفیگ، تغییر تنظیمات یا زدن *Reconnect now*، IP واقعی می‌توانست چند ثانیه نشت کند. دلیلش این بود که موتور VPN قبل از بالا آمدن جایگزینش متوقف می‌شد. حالا تا وقتی کیل‌سوییچ از شما محافظت می‌کند، موتور در حال اجرا هیچ‌وقت متوقف نمی‌شود. موتور جدید اول روی یک رابط شبکه‌ی دوم کنار آن بالا می‌آید، و موقع اتصال دوباره همان تونلِ مسدود نگه داشته می‌شود.

- IPv6 همیشه گرفته می‌شود و اگر خاموش باشد داخل تونل مسدود می‌شود. قبلاً در مک، روی شبکه‌هایی که IPv6 دارند، IPv6 از VPN رد نمی‌شد و مستقیم بیرون می‌رفت.
- بعد از کرش موتور، مسدودکننده فوراً اجرا می‌شود و برنامه فوراً «در حال اتصال دوباره» نشان می‌دهد.
- قطع کردن وسط اتصال دوباره دیگر موتوری را روشن باقی نمی‌گذارد.

## راهنمای نصب (فارسی)

**ویندوز:** فایل `AntiVPN-Setup-{{VERSION}}.exe` را اجرا کنید و دسترسی Administrator بدهید. اگر SmartScreen هشدار داد، **More info** و بعد **Run anyway** را بزنید.

**مک:**
۱. از منوی اپل ← **About This Mac** ببینید مک شما «Apple M…» است (فایل `arm64`) یا «Intel» (فایل `x64`).
۲. فایل `.dmg` را باز کنید و **Anti VPN** را داخل **Applications** بکشید.
۳. چون برنامه هنوز notarize نشده، یک بار در **Terminal** این را بزنید: `xattr -cr "/Applications/Anti VPN.app"`
۴. برنامه را باز کنید، کانفیگ اضافه کنید و وصل شوید. بار اول روی **Grant permission** بزنید و رمز مک را وارد کنید.
