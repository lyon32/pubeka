// SasPay (S25) : client, signature du webhook, faux pilotable. Documentation : https://docs.saspay.me
export { parseDecimalAmount, toDecimalText } from './amount';
export { createSaspayClient, type FetchLike, type SaspayClientOptions } from './client';
export {
  FakeSaspay,
  type FakeCall,
  type FakeOutcomeCommand,
  type FakePayOutcome,
  type FakeSaspayOptions,
  type FakeSession,
  type FakeWebhook,
} from './fake-saspay';
export {
  SaspayError,
  type CheckoutSessionStatus,
  type CheckoutStatusReading,
  type CreateCheckoutInput,
  type CreatedCheckout,
  type FeeChargeMode,
  type SaspayErrorKind,
  type SaspayPort,
  type TransactionStatus,
  type VerifiedTransaction,
} from './types';
export {
  parseSaspayWebhook,
  signSaspayWebhook,
  verifySaspayWebhook,
  WEBHOOK_TOLERANCE_SECONDS,
  type SaspayWebhookSignal,
  type WebhookSignatureCheck,
} from './webhook';
