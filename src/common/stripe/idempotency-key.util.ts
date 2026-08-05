// Deterministic idempotency keys so a client retry (network blip, double
// click, job re-run) never creates a duplicate resource on Stripe's side.
// Always derive the key from an id we already own — never Date.now()/random.
export function idempotencyKey(
  domain: string,
  operation: string,
  entityId: string,
): string {
  return `${domain}:${operation}:${entityId}`;
}
