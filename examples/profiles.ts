// User profiles: the use cases of the profiles guide, one function each. Every
// function takes the shared client and the user it is about.
import type { CallResult, Shahin } from '@aasaam/shahin-sdk-node';

/** A row of your users table, as your database returns it. */
export interface UserRow {
  id: string;
  name: string;
  plan: 'free' | 'pro' | 'team';
  country: string;
  city: string;
  emailVerified: boolean;
}

// #region signin
/** On sign-in or sign-up: set what is true now, and record the first values once. */
export function onSignIn(shahin: Shahin, user: UserRow, deviceId: string | undefined, source: string): CallResult {
  return shahin.identify(
    user.id,
    {
      name: user.name,
      plan: user.plan,
      email_verified: user.emailVerified,
      address: { country: user.country, city: user.city }, // stored as address.country and address.city
    },
    {
      deviceId, // the browser this happened in, when you have it
      ops: { setOnce: { signup_source: source, first_plan: user.plan } },
    },
  );
}
// #endregion

// #region add
/** After each paid order: count orders and sum the amount spent, without reading the profile first. */
export function recordPurchase(shahin: Shahin, userId: string, amount: number, paidAt: Date): CallResult {
  return shahin.identify(userId, { last_order_at: paidAt.toISOString() }, {
    ops: { add: { orders: 1, lifetime_value: amount } },
  });
}

/** A refund takes the amount back: add a negative number. */
export function recordRefund(shahin: Shahin, userId: string, amount: number): CallResult {
  return shahin.identify(userId, null, { ops: { add: { lifetime_value: -amount, refunds: 1 } } });
}
// #endregion

// #region lists
/** Feature flags as a list: union adds a value once, remove takes it out. */
export function enableBeta(shahin: Shahin, userId: string, feature: string): CallResult {
  return shahin.identify(userId, null, { ops: { union: { beta_features: feature } } });
}

export function disableBeta(shahin: Shahin, userId: string, feature: string): CallResult {
  return shahin.identify(userId, null, { ops: { remove: { beta_features: feature } } });
}

/** A history where repeats matter: append keeps every value, duplicates included. */
export function recordSearch(shahin: Shahin, userId: string, category: string): CallResult {
  return shahin.identify(userId, null, { ops: { append: { searched_categories: category } } });
}
// #endregion

// #region unset
/** The trial ended: the trial traits stop existing (setting them to null would not remove them). */
export function trialEnded(shahin: Shahin, userId: string): CallResult {
  return shahin.identify(userId, { plan: 'free' }, { ops: { unset: ['trial_ends_at', 'trial_days_left'] } });
}
// #endregion

// #region erase
/** The user closed the account: hide the profile from now on. Past events stay. */
export function accountClosed(shahin: Shahin, userId: string): CallResult {
  shahin.track('account_closed', null, { userId });
  return shahin.deleteUserProfile(userId);
}
// #endregion
