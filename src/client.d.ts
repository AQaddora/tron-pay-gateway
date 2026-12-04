// Type declarations for `tron-pay-gateway/client`.
export type IntentStatus = 'pending' | 'confirming' | 'paid' | 'underpaid' | 'expired'
export type Asset = 'USDT' | 'TRX'
export type Network = 'mainnet' | 'nile' | 'shasta'
export type Scope = 'payments:create' | 'payments:read' | 'webhooks:read' | 'webhooks:redeliver' | 'stats:read'
export type WebhookEventType = 'payment.confirming' | 'payment.paid' | 'payment.underpaid' | 'payment.expired'

export interface Payment {
  txId: string
  from: string
  /** decimal string */
  amount: string
  blockNumber: number | null
  confirmations: number
  confirmed: boolean
  dropped: boolean
  timestamp: string | null
  explorerUrl: string | null
}

export interface IntentEvent {
  type: string
  at: string | null
  data: Record<string, unknown>
}

export interface PaymentIntent {
  id: string
  object: 'payment_intent'
  status: IntentStatus
  asset: Asset
  network: Network | null
  /** what you asked for (decimal string) */
  amount: string
  /** what the customer must send; `static` strategy adds a tag, e.g. "25.0042" */
  expectedAmount: string
  receivedAmount: string
  address: string
  addressIndex: number | null
  strategy: 'hd' | 'static'
  reference: string | null
  description: string | null
  metadata: Record<string, unknown>
  webhookUrl: string | null
  successUrl: string | null
  cancelUrl: string | null
  confirmations: number
  requiredConfirmations: number
  paidLate: boolean
  createdAt: string
  updatedAt: string
  expiresAt: string
  paidAt: string | null
  payments: Payment[]
  /** only on get() */
  events?: IntentEvent[]
  checkoutUrl: string
}

export interface PublicPaymentIntent {
  id: string
  status: IntentStatus
  asset: Asset
  network: Network | null
  amount: string
  receivedAmount: string
  address: string
  addressUrl: string | null
  description: string | null
  reference: string | null
  confirmations: number
  requiredConfirmations: number
  exactAmountRequired: boolean
  successUrl: string | null
  cancelUrl: string | null
  createdAt: string
  expiresAt: string
  paidAt: string | null
  payments: Payment[]
  branding: { name?: string; logoUrl?: string; accent?: string; supportUrl?: string } | null
}

export interface CreatePaymentInput {
  /** decimal string or number, up to 6 decimals, > 0 */
  amount: string | number
  /** default USDT */
  asset?: Asset
  /** ≤ 200 chars; "{id}" is replaced with the new intent id */
  reference?: string
  /** ≤ 500 chars, shown on the checkout page */
  description?: string
  /** ≤ 4 KB, never shown to the customer */
  metadata?: Record<string, unknown>
  webhookUrl?: string
  /** "{id}" is replaced with the new intent id */
  successUrl?: string
  cancelUrl?: string
  /** 1 … 10080 (7 days) */
  expiresInMinutes?: number
}

export interface ListPaymentsParams {
  status?: IntentStatus
  /** exact match on your reference */
  reference?: string
  /** 1 … 200, default 50 */
  limit?: number
  offset?: number
}

export interface Page<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

export interface WebhookDelivery {
  id: string
  intentId: string
  event: WebhookEventType
  url: string
  /** the exact JSON string that was signed */
  payload: string
  status: 'pending' | 'delivered' | 'failed'
  attempts: number
  nextAttemptAt: number | null
  lastStatus: number | null
  lastError: string | null
  createdAt: number
  deliveredAt: number | null
}

/** `data` is the intent as it was at the event: with payments[], without events[] or checkoutUrl. */
export interface WebhookEvent {
  id: string
  object: 'event'
  type: WebhookEventType
  created: string
  data: Omit<PaymentIntent, 'checkoutUrl' | 'events'>
}

export interface ApiKey {
  id: string
  name: string
  /** first 12 characters, for display */
  prefix: string
  scopes: Scope[]
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
}

/** Returned by keys.create() only: `key` is the plaintext, shown once. */
export interface CreatedApiKey extends ApiKey {
  key: string
}

export interface Stats {
  total: number
  byStatus: Partial<Record<IntentStatus, number>>
  paidVolume: Record<Asset, string>
  paid24h: { count: number; USDT: string; TRX: string }
  daily: Array<{ date: string; count: number; USDT: string; TRX: string }>
  network: Network
  strategy: 'hd' | 'static'
  watcher: Record<string, unknown>
}

export interface Health {
  ok: boolean
  network: Network
  strategy: 'hd' | 'static'
  requiredConfirmations: number
  watcher: Record<string, unknown>
}

export type ErrorCode =
  | 'validation_error' | 'bad_request' | 'unauthorized' | 'insufficient_scope' | 'not_found' | 'payload_too_large' | 'rate_limited' | 'internal_error'
  | 'missing_api_key' | 'timeout' | 'aborted' | 'network_error' | 'bad_response' | 'bad_signature' | 'http_error' | string

export class GatewayError extends Error {
  name: 'GatewayError'
  /** HTTP status, or null when the request never completed */
  status: number | null
  code: ErrorCode
  /** the offending field for validation_error */
  field: string | null
  body?: unknown
  constructor(message: string, info: { status?: number | null; code: ErrorCode; field?: string | null; body?: unknown; cause?: unknown })
}

export interface GatewayClientOptions {
  /** absolute URL of the gateway mount, e.g. https://api.aqaddoura.com/pay */
  baseUrl: string
  /** master or scoped key; omit for public endpoints only */
  apiKey?: string
  /** default 15000 */
  timeoutMs?: number
  fetch?: typeof fetch
  userAgent?: string
}

export interface WaitForOptions {
  /** statuses that end the wait; default ['paid', 'underpaid', 'expired'] */
  until?: IntentStatus[]
  /** default 5000 */
  intervalMs?: number
  /** default 30 minutes */
  timeoutMs?: number
  signal?: AbortSignal
}

export class GatewayClient {
  constructor(options: GatewayClientOptions)
  readonly baseUrl: string
  readonly payments: {
    create(input: CreatePaymentInput): Promise<PaymentIntent>
    get(id: string): Promise<PaymentIntent>
    list(params?: ListPaymentsParams): Promise<Page<PaymentIntent>>
    events(id: string): Promise<IntentEvent[]>
    webhooks(id: string): Promise<WebhookDelivery[]>
    waitFor(id: string, options?: WaitForOptions): Promise<PaymentIntent>
  }
  readonly webhooks: {
    list(params?: { limit?: number }): Promise<WebhookDelivery[]>
    redeliver(id: string): Promise<WebhookDelivery>
  }
  readonly keys: {
    create(input: { name: string; scopes: Scope[] }): Promise<CreatedApiKey>
    list(): Promise<ApiKey[]>
    revoke(id: string): Promise<ApiKey>
  }
  stats(): Promise<Stats>
  health(): Promise<Health>
  request<T = unknown>(method: string, path: string, options?: { body?: unknown; auth?: boolean }): Promise<T>
}

export interface ParseWebhookInput {
  secret: string
  /** value of the x-tron-gateway-signature header */
  header: string | undefined
  /** the raw request body, not re-serialised JSON */
  body: string
  /** default 5 minutes */
  toleranceMs?: number
  now?: number
}

/** Verify the signature and parse the event; throws GatewayError('bad_signature'). */
export function parseWebhook(input: ParseWebhookInput): WebhookEvent

export function verifySignature(input: { secret: string; header: string | undefined; body: string; toleranceMs?: number; now?: number }): boolean
export function signPayload(secret: string, body: string, timestamp?: number): string
export const SIGNATURE_HEADER: 'x-tron-gateway-signature'
export const EVENT_HEADER: 'x-tron-gateway-event'
export const DELIVERY_HEADER: 'x-tron-gateway-delivery'
export const VERSION: string
export const SETTLED_STATUSES: IntentStatus[]
export const INTENT_STATUSES: IntentStatus[]
/** pi_ + 16 base-36 chars */
export const INTENT_ID_RE: RegExp
/** gwk_ + 40 base-36 chars: a scoped key (the master key has no fixed shape) */
export const API_KEY_RE: RegExp
