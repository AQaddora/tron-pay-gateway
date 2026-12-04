// Type declarations for `tron-pay-gateway/webhooks`.
export const SIGNATURE_HEADER: 'x-tron-gateway-signature'
export const EVENT_HEADER: 'x-tron-gateway-event'
export const DELIVERY_HEADER: 'x-tron-gateway-delivery'
export const EVENTS: readonly ['payment.confirming', 'payment.paid', 'payment.underpaid', 'payment.expired']
export const BACKOFF_MS: readonly number[]
export function signPayload(secret: string, body: string, timestamp?: number): string
export function verifySignature(input: { secret: string; header: string | undefined; body: string; toleranceMs?: number; now?: number }): boolean
