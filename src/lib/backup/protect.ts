import crypto from "node:crypto";
import { ValidationError } from "../accounting/errors.ts";

/**
 * Round 6 B8: "Protect this backup with a password".
 *
 * The whole backup is locked with the password (AES-256-GCM, the key made from the password with
 * scrypt). Without the password the file shows nothing: no names, no figures, not even which
 * files it holds. The password is not kept anywhere; if it is lost the backup cannot be opened.
 *
 * File layout: 8 letters that mark the file, 16 bytes of salt, 12 bytes of nonce, 16 bytes of
 * check tag, then the locked backup.
 */
const MARK = Buffer.from("ACCBKP1\n", "latin1");
const HEAD = MARK.length + 16 + 12 + 16;
export const MIN_BACKUP_PASSWORD = 8;

const keyFrom = (password: string, salt: Buffer) => crypto.scryptSync(password.normalize("NFKC"), salt, 32, { N: 16384, r: 8, p: 1 });

export function isProtectedBackup(file: Buffer): boolean {
  return file.length > HEAD && file.subarray(0, MARK.length).equals(MARK);
}

export function protectBackup(zip: Buffer, password: string): Buffer {
  if (typeof password !== "string" || password.length < MIN_BACKUP_PASSWORD) {
    throw new ValidationError(`Choose a password of at least ${MIN_BACKUP_PASSWORD} letters or digits for the backup.`);
  }
  if (password.length > 200) throw new ValidationError("That password is too long. Use 200 letters or fewer.");
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyFrom(password, salt), nonce);
  const locked = Buffer.concat([cipher.update(zip), cipher.final()]);
  return Buffer.concat([MARK, salt, nonce, cipher.getAuthTag(), locked]);
}

export function openProtectedBackup(file: Buffer, password: string | null | undefined): Buffer {
  if (!isProtectedBackup(file)) throw new ValidationError("This file is not a backup made by this app. Nothing was restored.");
  if (!password) throw new ValidationError("This backup is protected with a password. Type the password to restore it.");
  const salt = file.subarray(MARK.length, MARK.length + 16);
  const nonce = file.subarray(MARK.length + 16, MARK.length + 28);
  const tag = file.subarray(MARK.length + 28, HEAD);
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyFrom(String(password).slice(0, 200), salt), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(file.subarray(HEAD)), decipher.final()]);
  } catch {
    throw new ValidationError("That password is not right, or the file is damaged. Nothing was restored.");
  }
}
