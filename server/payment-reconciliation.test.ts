import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createWalletVariableSymbol } from "./payment-qr";

test("bank reconciliation is atomic, precise, idempotent, and retryable", async () => {
  const testDirectory = mkdtempSync(join(tmpdir(), "o5my-bank-reconciliation-"));
  process.env.DATABASE_PATH = join(testDirectory, "test.db");

  const importedModules = await Promise.all([
    import("./storage/db"),
    import("../shared/schema"),
    import("./storage/payments"),
  ]).catch(error => {
    delete process.env.DATABASE_PATH;
    rmSync(testDirectory, { recursive: true, force: true });
    throw error;
  });
  const [{ db, sqlite }, schema, paymentsModule] = importedModules;
  const { users, payments, bankTransactions, walletTransactions } = schema;
  const { BankReconciliationError, PaymentsStore } = paymentsModule;
  const store = new PaymentsStore();
  let sequence = 0;

  const createUser = (name: string, isActive = true) => db.insert(users).values({
    email: `${name.toLowerCase()}-${++sequence}@example.test`,
    password: "test-password-hash",
    name,
    role: "player",
    isActive,
    emailVerified: true,
  }).returning().get();

  const createPayment = (userId: number, amount = 1_000) => store.createPayment({
    userId,
    amount,
    fullPrice: amount,
    identity: "Integration test",
    dueDate: "2026-12-31",
    variableSymbol: null,
    description: "Integration test payment",
    status: "pending",
  });

  const createBankTransaction = (
    amount: number,
    options: { variableSymbol?: string | null; syncError?: string | null; payerName?: string } = {},
  ) => db.insert(bankTransactions).values({
    transactionId: `bank-test-${++sequence}`,
    amount,
    currency: "CZK",
    date: "2026-08-17T10:00:00.000Z",
    payerName: options.payerName ?? "Integration test payer",
    payerAccount: "1234567890",
    payerBankCode: "2010",
    payerIban: "CZ0000000000000000000000",
    variableSymbol: options.variableSymbol ?? null,
    constantSymbol: null,
    memo: null,
    syncError: options.syncError ?? null,
    rawData: "{}",
    matchedPaymentId: null,
    syncedAt: "2026-08-17T10:01:00.000Z",
  }).returning().get();

  const expectReconciliationError = (
    operation: () => unknown,
    expectedCode: string,
  ) => assert.throws(operation, (error: unknown) => (
    error instanceof BankReconciliationError
    && error.code === expectedCode
  ));

  try {
    const actor = db.insert(users).values({
      email: "admin@example.test",
      password: "test-password-hash",
      name: "Admin",
      role: "admin",
      isActive: true,
      emailVerified: true,
    }).returning().get();

    const walletPaymentUser = createUser("Wallet payment");
    db.insert(walletTransactions).values({
      userId: walletPaymentUser.id,
      bankTransactionId: null,
      paymentId: null,
      amount: 400,
      description: "Wallet test credit",
    }).run();
    const unaffordableWalletPayment = createPayment(walletPaymentUser.id, 500);
    assert.equal(unaffordableWalletPayment.status, "pending");
    assert.equal(unaffordableWalletPayment.walletAppliedAmount, 0);
    assert.equal(store.getWalletBalance(walletPaymentUser.id), 400);
    const affordableWalletPayment = createPayment(walletPaymentUser.id, 300);
    assert.equal(affordableWalletPayment.status, "paid");
    assert.equal(affordableWalletPayment.walletAppliedAmount, 300);
    assert.equal(store.getWalletBalance(walletPaymentUser.id), 100);
    const laterWalletPayment = createPayment(walletPaymentUser.id, 300);
    assert.equal(laterWalletPayment.status, "pending");
    assert.deepEqual(store.applyWalletToEligiblePayments(walletPaymentUser.id, actor.id), {
      settled: 0,
      amount: 0,
      paymentIds: [],
    });
    store.createWalletTransaction({
      userId: walletPaymentUser.id,
      bankTransactionId: null,
      paymentId: null,
      amount: 200,
      description: "Wallet top-up",
      createdBy: actor.id,
    });
    assert.equal(store.getWalletBalance(walletPaymentUser.id), 300);
    const settlement = store.applyWalletToEligiblePayments(walletPaymentUser.id, actor.id);
    assert.deepEqual(settlement, { settled: 1, amount: 300, paymentIds: [laterWalletPayment.id] });
    assert.equal(store.getPayment(laterWalletPayment.id)?.status, "paid");
    assert.equal(store.getWalletBalance(walletPaymentUser.id), 0);

    const walletSyncUser = createUser("Wallet sync");
    store.createWalletTransaction({
      userId: walletSyncUser.id,
      bankTransactionId: null,
      paymentId: null,
      amount: 1_000,
      description: "Wallet sync credit",
      createdBy: actor.id,
    });
    const walletSyncPayments = [300, 400].map((amount, index) => db.insert(payments).values({
      userId: walletSyncUser.id,
      amount,
      fullPrice: amount,
      identity: "Wallet sync",
      walletAppliedAmount: 0,
      dueDate: `2026-12-${30 + index}`,
      variableSymbol: `wallet-sync-${index}`,
      description: "Existing wallet-sync payment",
      status: "pending",
    }).returning().get());
    assert.deepEqual(store.applyWalletToEligiblePayments(undefined, actor.id), {
      settled: 2,
      amount: 700,
      paymentIds: walletSyncPayments.map(payment => payment.id),
    });
    assert.deepEqual(walletSyncPayments.map(payment => store.getPayment(payment.id)?.status), ["paid", "paid"]);
    assert.equal(store.getWalletBalance(walletSyncUser.id), 300);

    const exactUser = createUser("Exact");
    const exactPayment = createPayment(exactUser.id);
    const exactBankTransaction = createBankTransaction(100_000);
    const exact = store.reconcileBankTransaction({
      bankTransactionId: exactBankTransaction.id,
      userId: exactUser.id,
      paymentId: exactPayment.id,
      actorId: actor.id,
    });
    assert.equal(exact.payment?.status, "paid");
    assert.equal(exact.walletCredit, 0);
    assert.equal(exact.transaction.matchedPaymentId, exactPayment.id);
    assert.equal(exact.transaction.reconciledUserId, exactUser.id);
    assert.equal(exact.transaction.reconciledBy, actor.id);
    assert.ok(exact.transaction.reconciledAt);
    assert.equal(store.getWalletBalance(exactUser.id), 0);
    expectReconciliationError(
      () => store.updatePaymentStatus(exactPayment.id, "pending"),
      "PAYMENT_RECONCILED",
    );
    assert.equal(store.getPayment(exactPayment.id)?.status, "paid");
    expectReconciliationError(
      () => store.deletePayment(exactPayment.id),
      "PAYMENT_RECONCILED",
    );
    assert.ok(store.getPayment(exactPayment.id));
    expectReconciliationError(() => store.reconcileBankTransaction({
      bankTransactionId: exactBankTransaction.id,
      userId: exactUser.id,
      paymentId: exactPayment.id,
      actorId: actor.id,
    }), "TRANSACTION_ALREADY_RECONCILED");

    const overpaymentUser = createUser("Overpayment");
    const overpayment = createPayment(overpaymentUser.id);
    const overpaymentBankTransaction = createBankTransaction(120_000);
    const overpaymentResult = store.reconcileBankTransaction({
      bankTransactionId: overpaymentBankTransaction.id,
      userId: overpaymentUser.id,
      paymentId: overpayment.id,
      actorId: actor.id,
    });
    assert.equal(overpaymentResult.payment?.status, "paid");
    assert.equal(overpaymentResult.walletCredit, 200);
    assert.equal(store.getWalletBalance(overpaymentUser.id), 200);
    const overpaymentLedgerEntry = db.select().from(walletTransactions).all()
      .find(entry => entry.bankTransactionId === overpaymentBankTransaction.id);
    assert.equal(overpaymentLedgerEntry?.userId, overpaymentUser.id);
    assert.equal(overpaymentLedgerEntry?.amount, 200);

    const walletUser = createUser("Wallet");
    const walletBankTransaction = createBankTransaction(50_000);
    const walletResult = store.reconcileBankTransaction({
      bankTransactionId: walletBankTransaction.id,
      userId: walletUser.id,
      actorId: actor.id,
    });
    assert.equal(walletResult.payment, null);
    assert.equal(walletResult.walletCredit, 500);
    assert.equal(walletResult.transaction.matchedPaymentId, null);
    assert.equal(store.getWalletBalance(walletUser.id), 500);

    const payAllUser = createUser("Pay all");
    const payAllPayment = createPayment(payAllUser.id);
    const payAllBankTransaction = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T10:30:00.000Z",
      payerName: payAllUser.name,
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: createWalletVariableSymbol(payAllUser.id),
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T10:31:00.000Z",
    });
    assert.equal(payAllBankTransaction.matched, true);
    assert.equal(payAllBankTransaction.transaction.matchedPaymentId, null);
    assert.equal(payAllBankTransaction.transaction.reconciledUserId, payAllUser.id);
    assert.ok(payAllBankTransaction.transaction.reconciledAt);
    assert.equal(store.getWalletBalance(payAllUser.id), 0);
    assert.equal(store.getPayment(payAllPayment.id)?.status, "paid");
    const payAllWalletCredit = db.select().from(walletTransactions).all()
      .find(entry => entry.bankTransactionId === payAllBankTransaction.transaction.id);
    assert.equal(payAllWalletCredit?.amount, 1_000);

    const ignoredUser = createUser("Ignored target");
    const ignoredPayment = createPayment(ignoredUser.id);
    const strangerTransaction = createBankTransaction(100_000, { payerName: "Unknown person" });
    const ignoredTransaction = store.ignoreBankTransaction(strangerTransaction.id, actor.id);
    assert.equal(ignoredTransaction.matchedPaymentId, null);
    assert.equal(ignoredTransaction.reconciledUserId, null);
    assert.equal(ignoredTransaction.reconciledBy, actor.id);
    assert.ok(ignoredTransaction.reconciledAt);
    assert.equal(store.getPayment(ignoredPayment.id)?.status, "pending");
    assert.equal(store.getWalletBalance(ignoredUser.id), 0);
    assert.equal(store.getUnmatchedBankTransactions().some(transaction => (
      transaction.id === strangerTransaction.id
    )), false);
    expectReconciliationError(
      () => store.reconcileBankTransaction({
        bankTransactionId: strangerTransaction.id,
        userId: ignoredUser.id,
        actorId: actor.id,
      }),
      "TRANSACTION_ALREADY_RECONCILED",
    );

    const rejectedUser = createUser("Rejected");
    const underpaidPayment = createPayment(rejectedUser.id);
    const underpaidBankTransaction = createBankTransaction(99_900);
    expectReconciliationError(() => store.reconcileBankTransaction({
      bankTransactionId: underpaidBankTransaction.id,
      userId: rejectedUser.id,
      paymentId: underpaidPayment.id,
      actorId: actor.id,
    }), "UNDERPAYMENT");
    assert.equal(store.getPayment(underpaidPayment.id)?.status, "pending");
    assert.equal(
      db.select().from(bankTransactions).all().find(row => row.id === underpaidBankTransaction.id)?.reconciledAt,
      null,
    );

    const fractionalPayment = createPayment(rejectedUser.id);
    const fractionalBankTransaction = createBankTransaction(100_050);
    expectReconciliationError(() => store.reconcileBankTransaction({
      bankTransactionId: fractionalBankTransaction.id,
      userId: rejectedUser.id,
      paymentId: fractionalPayment.id,
      actorId: actor.id,
    }), "FRACTIONAL_WALLET_CREDIT");
    assert.equal(store.getPayment(fractionalPayment.id)?.status, "pending");
    assert.equal(store.getWalletBalance(rejectedUser.id), 0);
    assert.equal(
      db.select().from(bankTransactions).all().find(row => row.id === fractionalBankTransaction.id)?.reconciledAt,
      null,
    );

    const retryUser = createUser("Retry");
    const retryPayment = createPayment(retryUser.id);
    const retryBankTransaction = createBankTransaction(100_000, {
      variableSymbol: retryPayment.variableSymbol,
      syncError: "amount_mismatch",
    });
    const retryResult = store.retryUnmatchedBankTransactions();
    assert.equal(retryResult.matched, 1);
    assert.equal(store.getPayment(retryPayment.id)?.status, "paid");
    const persistedRetriedTransaction = db.select().from(bankTransactions).all()
      .find(row => row.id === retryBankTransaction.id);
    assert.equal(persistedRetriedTransaction?.matchedPaymentId, retryPayment.id);
    assert.equal(persistedRetriedTransaction?.reconciledUserId, retryUser.id);
    assert.equal(persistedRetriedTransaction?.syncError, null);
    assert.ok(persistedRetriedTransaction?.reconciledAt);

    const automaticUser = createUser("Automatic");
    const automaticPayment = createPayment(automaticUser.id);
    const automaticResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T11:00:00.000Z",
      payerName: "Automatic payer",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: automaticPayment.variableSymbol,
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T11:01:00.000Z",
    });
    assert.equal(automaticResult.matched, true);
    assert.equal(automaticResult.transaction.reconciledUserId, automaticUser.id);
    assert.equal(automaticResult.transaction.reconciledBy, null);
    assert.ok(automaticResult.transaction.reconciledAt);

    db.update(payments).set({ status: "pending" }).where(eq(payments.id, automaticPayment.id)).run();
    const duplicateAutomaticResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T11:05:00.000Z",
      payerName: "Duplicate automatic payer",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: automaticPayment.variableSymbol,
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T11:06:00.000Z",
    });
    assert.equal(duplicateAutomaticResult.matched, false);
    assert.equal(duplicateAutomaticResult.transaction.matchedPaymentId, null);
    db.update(payments).set({ status: "paid" }).where(eq(payments.id, automaticPayment.id)).run();

    const nameMatchUser = createUser("Name Match");
    const nameMatchPayment = createPayment(nameMatchUser.id);
    const nameMatchResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T12:00:00.000Z",
      payerName: "MATCH NAME",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: null,
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T12:01:00.000Z",
    });
    assert.equal(nameMatchResult.matched, true);
    assert.equal(nameMatchResult.transaction.matchedPaymentId, nameMatchPayment.id);

    const wrongSymbolUser = createUser("Wrong Symbol");
    const wrongSymbolPayment = createPayment(wrongSymbolUser.id);
    const wrongSymbolResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T12:05:00.000Z",
      payerName: "SYMBOL WRONG",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: "999999",
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T12:06:00.000Z",
    });
    assert.equal(wrongSymbolResult.matched, true);
    assert.equal(wrongSymbolResult.transaction.matchedPaymentId, wrongSymbolPayment.id);

    const firstSharedUser = createUser("First Shared");
    const secondSharedUser = createUser("Second Shared");
    const firstSharedPayment = createPayment(firstSharedUser.id);
    const secondSharedPayment = createPayment(secondSharedUser.id);
    db.update(payments).set({ variableSymbol: "777" }).where(eq(payments.id, firstSharedPayment.id)).run();
    db.update(payments).set({ variableSymbol: "777" }).where(eq(payments.id, secondSharedPayment.id)).run();
    const sharedSymbolResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T12:10:00.000Z",
      payerName: "SHARED SECOND",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: "777",
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T12:11:00.000Z",
    });
    assert.equal(sharedSymbolResult.matched, true);
    assert.equal(sharedSymbolResult.transaction.matchedPaymentId, secondSharedPayment.id);

    const ambiguousUser = createUser("Ambiguous Person");
    createPayment(ambiguousUser.id);
    createPayment(ambiguousUser.id);
    const ambiguousResult = store.importBankTransaction({
      transactionId: `bank-test-${++sequence}`,
      amount: 100_000,
      currency: "CZK",
      date: "2026-08-17T12:15:00.000Z",
      payerName: "PERSON AMBIGUOUS",
      payerAccount: "1234567890",
      payerBankCode: "2010",
      payerIban: "CZ0000000000000000000000",
      variableSymbol: null,
      constantSymbol: null,
      memo: null,
      syncError: null,
      rawData: "{}",
      matchedPaymentId: null,
      syncedAt: "2026-08-17T12:16:00.000Z",
    });
    assert.equal(ambiguousResult.matched, false);
    assert.equal(ambiguousResult.transaction.matchedPaymentId, null);

    assert.equal(db.select().from(payments).all().filter(payment => payment.status === "paid").length, 12);
  } finally {
    sqlite.close();
    delete process.env.DATABASE_PATH;
    rmSync(testDirectory, { recursive: true, force: true });
  }
});
