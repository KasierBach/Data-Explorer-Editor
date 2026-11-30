import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillingService } from '@/core/services/BillingService';
import { BillingTab } from './BillingTab';

vi.mock('@/core/services/BillingService', () => ({
  BillingService: { getCheckoutOptions: vi.fn() },
}));

const checkoutOptions = vi.mocked(BillingService.getCheckoutOptions);

describe('BillingTab', () => {
  beforeEach(() => {
    checkoutOptions.mockReset().mockResolvedValue([
      { planCode: 'pro_monthly', providers: ['momo', 'zalopay'] },
      { planCode: 'pro_yearly', providers: ['momo', 'zalopay'] },
    ]);
  });

  const renderBilling = (plan = 'free') => {
    const actions = {
      handleStartCheckout: vi.fn(),
      handleRefreshBilling: vi.fn(),
    };

    render(
      <BillingTab
        user={{
          email: 'admin@dataexplorer.com',
          plan,
          planExpiresAt: plan === 'pro' ? '2026-06-17T00:00:00.000Z' : undefined,
          subscriptionStatus: plan === 'pro' ? 'active' : 'inactive',
        }}
        t={(key) => key}
        isLoading={false}
        actions={actions}
      />,
    );

    return actions;
  };

  it('shows the MoMo and ZaloPay choices returned by the server', async () => {
    renderBilling();

    expect(screen.queryByText(/visa ending in 4242/i)).not.toBeInTheDocument();
    expect(screen.getByText('149,000 VND')).toBeInTheDocument();
    expect(screen.getByText('~$5.99')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /monthly with momo/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /yearly with zalopay/i })).toBeInTheDocument();
  });

  it('starts checkout with the selected plan and provider', async () => {
    const actions = renderBilling();

    fireEvent.click(await screen.findByRole('button', { name: /monthly with momo/i }));

    expect(actions.handleStartCheckout).toHaveBeenCalledWith('pro_monthly', 'momo');
  });

  it('shows each plan only with the providers returned for it', async () => {
    checkoutOptions.mockResolvedValueOnce([
      { planCode: 'pro_monthly', providers: ['momo'] },
      { planCode: 'pro_yearly', providers: [] },
    ]);
    renderBilling();

    expect(await screen.findByRole('button', { name: /monthly with momo/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /zalopay|yearly with/i })).not.toBeInTheDocument();
    expect(screen.getByText('billingAvailability.planUnavailable')).toBeInTheDocument();
  });

  it('keeps checkout closed when availability fails or there are no options', async () => {
    checkoutOptions.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce([]);
    renderBilling();

    expect(await screen.findByText('billingAvailability.error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /momo|zalopay/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('billingAvailability.unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /momo|zalopay/i })).not.toBeInTheDocument();
  });
});
