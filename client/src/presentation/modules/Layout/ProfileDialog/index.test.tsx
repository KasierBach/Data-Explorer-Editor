import { createRef } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ProfileDialog } from './index';
import { useAppStore } from '@/core/services/store';

vi.mock('./hooks/useProfileLogic', async () => {
  const ReactModule = await import('react');

  return {
    useProfileLogic: (_isOpen: boolean, initialTab?: string) => {
      const [activeTab, setActiveTab] = ReactModule.useState(initialTab || 'profile');

      return {
        user: null,
        isLoading: false,
        profileState: {},
        appearanceState: {
          language: 'en',
        },
        notificationsState: {},
        securityState: {},
        activeTab,
        setActiveTab,
        actions: {},
      };
    },
  };
});

vi.mock('./components/ProfileTab', () => ({
  ProfileTab: () => (
    <div style={{ height: '1200px' }}>
      <div>Profile content</div>
    </div>
  ),
}));

vi.mock('./components/AppearanceTab', () => ({
  AppearanceTab: () => <div>Appearance content</div>,
}));

vi.mock('./components/BillingTab', () => ({
  BillingTab: () => <div>Billing content</div>,
}));

vi.mock('./components/NotificationsTab', () => ({
  NotificationsTab: () => <div>Notifications content</div>,
}));

vi.mock('./components/SecurityTab', () => ({
  SecurityTab: () => <div>Security content</div>,
}));

vi.mock('./components/AiConfigTab', () => ({
  AiConfigTab: () => <div>AI config content</div>,
}));

vi.mock('./components/AdvancedTab', () => ({
  AdvancedTab: () => <div>Advanced content</div>,
}));

describe('ProfileDialog', () => {
  it('uses the active app language instead of the persisted profile language', () => {
    useAppStore.setState({ lang: 'vi' });

    render(<ProfileDialog isOpen={true} onClose={vi.fn()} initialTab="profile" />);

    expect(screen.getByRole('heading', { name: 'C\u00e0i \u0111\u1eb7t t\u00e0i kho\u1ea3n' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'C\u00e0i \u0111\u1eb7t n\u00e2ng cao' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '\u0110\u00f3ng' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  });

  it('resets the content scroll position when switching tabs and after the next frame', async () => {
    useAppStore.setState({ lang: 'en' });
    render(<ProfileDialog isOpen={true} onClose={vi.fn()} initialTab="profile" />);

    const profileContent = screen.getByText('Profile content');
    const contentArea = profileContent.parentElement?.parentElement as HTMLDivElement;

    contentArea.scrollTop = 240;
    expect(contentArea.scrollTop).toBe(240);

    fireEvent.click(screen.getByRole('button', { name: /advanced settings/i }));

    const advancedContent = screen.getByText('Advanced content');
    const updatedContentArea = advancedContent.parentElement as HTMLDivElement;

    expect(updatedContentArea.scrollTop).toBe(0);

    updatedContentArea.scrollTop = 120;
    await waitFor(() => expect(updatedContentArea.scrollTop).toBe(0));
  });

  it('returns focus to the specified control when closing the dialog', async () => {
    useAppStore.setState({ lang: 'en' });
    const returnFocusRef = createRef<HTMLButtonElement>();
    const onClose = vi.fn();
    const { rerender } = render(
      <>
        <button type="button" ref={returnFocusRef}>Account menu</button>
        <ProfileDialog isOpen onClose={onClose} returnFocusRef={returnFocusRef} />
      </>,
    );

    expect(returnFocusRef.current).not.toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();

    rerender(
      <>
        <button type="button" ref={returnFocusRef}>Account menu</button>
        <ProfileDialog isOpen={false} onClose={onClose} returnFocusRef={returnFocusRef} />
      </>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Account menu' })).toHaveFocus());
  });
});
