const crypto = require("crypto");
const { URLSearchParams } = require("url");
const { BOT_TOKEN } = require("../config/config");
const logger = require("../core/logger");

const DEFAULT_INITDATA_MAX_AGE_SEC = parseInt(process.env.TELEGRAM_INITDATA_MAX_AGE_SEC, 10) || 3600; // 1 hour replay window

function validateTelegramInitData(initData, options = {}) {
  if (!initData || !BOT_TOKEN) return false;
  const maxAgeSeconds = (typeof options.maxAgeSeconds === "number" && options.maxAgeSeconds > 0)
    ? options.maxAgeSeconds
    : DEFAULT_INITDATA_MAX_AGE_SEC;

  try {
    const urlParams = new URLSearchParams(initData);
    const hash = urlParams.get("hash");
    if (!hash || typeof hash !== "string" || hash.length !== 64) return false;
    urlParams.delete("hash");

    // Strictly enforce auth_date presence and expiration to prevent replay attacks
    const rawAuthDate = urlParams.get("auth_date");
    if (!rawAuthDate) return false;
    const authDate = parseInt(rawAuthDate, 10);
    if (!Number.isFinite(authDate) || authDate <= 0) return false;

    const now = Math.floor(Date.now() / 1000);
    // Allow up to 60s future drift (clock skew) and reject expired initData (> maxAgeSeconds, default 1h)
    if (authDate > now + 60 || (now - authDate) > maxAgeSeconds) {
      return false;
    }

    const keys = Array.from(urlParams.keys()).sort();
    const dataCheckString = keys.map(key => `${key}=${urlParams.get(key)}`).join("\n");

    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const hex = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

    if (hex.length !== hash.length) return false;
    return crypto.timingSafeEqual(Buffer.from(hex, 'hex'), Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

const socketAuthMiddleware = (socket, next) => {
  try {
    const initData = socket.handshake.auth?.initData;
    const isMockAuthEnabled = process.env.ALLOW_MOCK_AUTH === "true";
    const isAllowedEnv = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";

    // 1. Local Bypass (strictly forbidden outside non-production test/development environments)
    if (isMockAuthEnabled) {
      if (!isAllowedEnv) {
        logger.error("SECURITY ALERT: ALLOW_MOCK_AUTH attempted in non-development/non-test environment!");
        return next(new Error("Authentication error: Mock auth forbidden outside development or test environments"));
      }
      let userObj = { id: "mock_user_" + Math.floor(Math.random() * 10000), first_name: "MockUser" };
      if (initData) {
        const params = new URLSearchParams(initData);
        const userStr = params.get("user");
        if (userStr) {
          try {
            userObj = JSON.parse(decodeURIComponent(userStr));
          } catch {
            // ignore JSON parse error in mock mode
          }
        }
      }
      socket.user = userObj;
      return next();
    }

    // 2. Strict Telegram Auth
    if (!initData) {
      return next(new Error("Authentication error: Missing initData"));
    }

    if (!validateTelegramInitData(initData)) {
      return next(new Error("Authentication error: Invalid signature"));
    }

    const urlParams = new URLSearchParams(initData);
    const userStr = urlParams.get("user");
    if (userStr) {
      socket.user = JSON.parse(decodeURIComponent(userStr));
    } else {
      return next(new Error("Authentication error: Missing user context"));
    }

    next();
  } catch (error) {
    logger.error("Socket auth error:", { error: error.message });
    next(new Error("Authentication error: Internal validation failure"));
  }
};

module.exports = { validateTelegramInitData, socketAuthMiddleware };
