import { allowInsecureDatabaseTls } from './database-network.util';

describe('database TLS default', () => {
  const original = process.env.ALLOW_INSECURE_DATABASE_TLS;

  afterEach(() => {
    if (original === undefined) delete process.env.ALLOW_INSECURE_DATABASE_TLS;
    else process.env.ALLOW_INSECURE_DATABASE_TLS = original;
  });

  it.each([undefined, '', 'false', 'TRUE', 'invalid'])(
    'verifies certificates when the override is %p',
    (value) => {
      if (value === undefined) delete process.env.ALLOW_INSECURE_DATABASE_TLS;
      else process.env.ALLOW_INSECURE_DATABASE_TLS = value;

      expect(allowInsecureDatabaseTls()).toBe(false);
    },
  );

  it('accepts only the explicit insecure opt-in', () => {
    process.env.ALLOW_INSECURE_DATABASE_TLS = 'true';

    expect(allowInsecureDatabaseTls()).toBe(true);
  });
});
