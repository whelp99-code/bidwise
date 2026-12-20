import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const FORMAT = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{128})$/;
const MAX_SLOTS = 2;
let activeSlots = 0;

function passwordIsValid(password) {
  return typeof password === "string" && password.length >= 1 && password.length <= 128 && Buffer.byteLength(password, "utf8") <= 512;
}

function passwordError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function derive(password, salt) {
  if (activeSlots >= MAX_SLOTS) throw passwordError("AUTH_BUSY");
  activeSlots += 1;
  try {
    return await scryptAsync(password, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  } catch (error) {
    if (error?.code === "AUTH_BUSY") throw error;
    throw passwordError("AUTH_PASSWORD_UNAVAILABLE");
  } finally {
    activeSlots -= 1;
  }
}

export async function hashPassword(password) {
  if (!passwordIsValid(password)) throw passwordError("AUTH_PASSWORD_INVALID");
  let salt;
  try { salt = randomBytes(16); } catch { throw passwordError("AUTH_PASSWORD_UNAVAILABLE"); }
  const key = await derive(password, salt);
  return `scrypt-v1$${salt.toString("hex")}$${Buffer.from(key).toString("hex")}`;
}

export async function verifyPassword(input) {
  const { hash, password } = input ?? {};
  if (!passwordIsValid(password) || typeof hash !== "string") return false;
  const parsed = FORMAT.exec(hash);
  if (!parsed) return false;
  const actual = await derive(password, Buffer.from(parsed[1], "hex"));
  const expected = Buffer.from(parsed[2], "hex");
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), expected);
}
