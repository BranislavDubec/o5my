import assert from "node:assert/strict";
import { test } from "node:test";
import { createWalletTopUpQrPayload, WALLET_TOP_UP_MESSAGE_PREFIX } from "./payment-qr";

test("wallet top-up QR contains one amount and a wallet marker without a payment variable symbol", () => {
  const payload = createWalletTopUpQrPayload({
    iban: "CZ6508000000192000145399",
    recipientName: "O5MY Futsal",
    currency: "CZK",
  }, 1_250, "Test Member");

  assert.match(payload, /AM:1250\.00/);
  assert.match(payload, new RegExp(`MSG:${WALLET_TOP_UP_MESSAGE_PREFIX} Test Member`));
  assert.doesNotMatch(payload, /X-VS:/);
});
