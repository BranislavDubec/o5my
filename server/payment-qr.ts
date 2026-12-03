import type { Payment } from "@shared/schema";

export interface PaymentAccountSettings {
  iban: string;
  recipientName: string;
  currency: string;
}

export const WALLET_TOP_UP_MESSAGE_PREFIX = "O5MY WALLET:";

export function normalizeIban(value: string): string {
  return value.replace(/\s+/g, "").toUpperCase();
}

export function isValidIban(value: string): boolean {
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(normalizeIban(value));
}

function sanitizeSpaydValue(value: string, maxLength: number): string {
  return value
    .replace(/[\r\n*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function createPaymentQrPayload(
  payment: Payment,
  settings: PaymentAccountSettings,
  amount = payment.amount,
): string {
  const fields = [
    "SPD*1.0",
    `ACC:${normalizeIban(settings.iban)}`,
    `AM:${amount.toFixed(2)}`,
    `CC:${settings.currency.toUpperCase()}`,
    `X-VS:${payment.variableSymbol}`,
  ];

  const message = sanitizeSpaydValue(payment.description, 60);
  const recipientName = sanitizeSpaydValue(settings.recipientName, 35);
  if (message) fields.push(`MSG:${message}`);
  if (recipientName) fields.push(`RN:${recipientName}`);

  return fields.join("*");
}

export function createWalletTopUpQrPayload(
  settings: PaymentAccountSettings,
  amount: number,
  memberName: string,
): string {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Wallet top-up amount must be a positive whole number");
  }

  const fields = [
    "SPD*1.0",
    `ACC:${normalizeIban(settings.iban)}`,
    `AM:${amount.toFixed(2)}`,
    `CC:${settings.currency.toUpperCase()}`,
    `MSG:${sanitizeSpaydValue(`${WALLET_TOP_UP_MESSAGE_PREFIX} ${memberName}`, 60)}`,
  ];

  const recipientName = sanitizeSpaydValue(settings.recipientName, 35);
  if (recipientName) fields.push(`RN:${recipientName}`);

  return fields.join("*");
}
