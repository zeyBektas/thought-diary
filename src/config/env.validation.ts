import * as Joi from 'joi';

export const DEFAULT_HOST = '127.0.0.1';

const localMailRefusal =
  'MAIL_DELIVERY=local is only allowed when NODE_ENV is explicitly development or test';

export const validationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),

  PORT: Joi.number().default(5000),

  // Interface the HTTP server listens on: an IP address or hostname. Loopback
  // by default, so the API is reachable only from this machine unless a
  // deployment sets HOST explicitly (for example 0.0.0.0 inside a container).
  // Invalid values (ports, URLs, CIDR ranges) are rejected at startup.
  HOST: Joi.string().hostname().default(DEFAULT_HOST),

  DATABASE_URL: Joi.string().required(),

  JWT_ACCESS_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRES_IN: Joi.string().default('15m'),

  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_REFRESH_EXPIRES_IN: Joi.string().default('30d'),

  // `none` fails closed. `local` captures messages in a private local outbox
  // and is accepted only in development or test (see the rule below).
  MAIL_DELIVERY: Joi.string().valid('none', 'local').default('none'),
  LOCAL_MAIL_DIR: Joi.string().trim().min(1),
}).custom((value: { MAIL_DELIVERY: string }, helpers) => {
  // Judge the supplied NODE_ENV, not the `development` default: a host that
  // omits NODE_ENV must not be able to select the local outbox.
  const original = helpers.original as { NODE_ENV?: unknown } | undefined;
  if (
    value.MAIL_DELIVERY === 'local' &&
    original?.NODE_ENV !== 'development' &&
    original?.NODE_ENV !== 'test'
  )
    return helpers.message({ custom: localMailRefusal });
  return value;
});
