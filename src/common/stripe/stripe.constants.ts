// DI token for the injectable Stripe client. Injecting by token (rather than
// importing `stripe` directly in services) lets unit tests provide a mock
// implementation with no network calls.
export const STRIPE_CLIENT = 'STRIPE_CLIENT';

// Keep in lockstep with the installed `stripe` package version — stripe-node
// pins its TypeScript types to the API version current at release time, so an
// SDK upgrade may require bumping this string too.
export const STRIPE_API_VERSION = '2026-07-29.dahlia';
