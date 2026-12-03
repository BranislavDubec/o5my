import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWalletTopUpQrPayload,
  createWalletVariableSymbol,
  parseWalletVariableSymbol,
  WALLET_TOP_UP_MESSAGE_PREFIX,
} from "./payment-qr";

test("wallet top-up QR has a member-specific wallet variable symbol", () => {
  const payload = createWalletTopUpQrPayload({
    iban: "CZ6508000000192000145399",
    recipientName: "O5MY Futsal",
    currency: "CZK",
  }, 1_250, "Test Member", 123);

  assert.match(payload, /AM:1250\.00/);
  assert.match(payload, /X-VS:9000000123/);
  assert.match(payload, new RegExp(`MSG:${WALLET_TOP_UP_MESSAGE_PREFIX} Test Member`));
  assert.equal(createWalletVariableSymbol(123), "9000000123");
  assert.equal(parseWalletVariableSymbol("9000000123"), 123);
  assert.equal(parseWalletVariableSymbol("123"), null);
});
