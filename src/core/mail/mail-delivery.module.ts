import { Module } from '@nestjs/common';
import { frontendOrigin } from './mail-content';
import { LocalMailCapture, localMailDirectory } from './local-mail-capture';
import { MailDelivery, UnconfiguredMailDelivery } from './mail-delivery';

export {
  deliver,
  MailDelivery,
  UnconfiguredMailDelivery,
  type MailMessage,
} from './mail-delivery';

export const LOCAL_MAIL_ENVIRONMENTS = ['development', 'test'] as const;
export const LOCAL_MAIL_REFUSAL =
  'MAIL_DELIVERY=local is only allowed when NODE_ENV is development or test.';

// Selects the delivery adapter. `none` (the default) fails closed. `local`
// captures messages on this machine and is refused outside development and
// test, so the application does not start. Unknown values are refused too:
// there is never a silent fallback between adapters. `env` is read after
// ConfigModule has validated the configuration and loaded `.env`.
export function createMailDelivery(
  env: NodeJS.ProcessEnv = process.env,
): MailDelivery {
  const mode = env.MAIL_DELIVERY || 'none';
  if (mode === 'none') return new UnconfiguredMailDelivery();
  if (mode === 'local') {
    if (
      !(LOCAL_MAIL_ENVIRONMENTS as readonly string[]).includes(
        env.NODE_ENV ?? '',
      )
    )
      throw new Error(LOCAL_MAIL_REFUSAL);
    return new LocalMailCapture(localMailDirectory(env), frontendOrigin(env));
  }
  throw new Error('Unsupported MAIL_DELIVERY value.');
}

@Module({
  providers: [
    { provide: MailDelivery, useFactory: () => createMailDelivery() },
  ],
  exports: [MailDelivery],
})
export class MailDeliveryModule {}
