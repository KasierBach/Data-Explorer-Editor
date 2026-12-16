import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/core/services/store';
import { MemoryRouter } from 'react-router-dom';
import { PipelinesPage } from './PipelinesPage';
import { PipelineSelect } from './PipelineStepSettings';

vi.mock('@/presentation/modules/Layout/Navbar', () => ({ Navbar: () => null }));

const initialState = useAppStore.getInitialState();
const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'VND' });

function previewRows() {
    return within(screen.getByRole('table', { name: 'Data preview for the selected step' }))
        .getAllByRole('row')
        .slice(1)
        .map(row => within(row).getAllByRole('cell').map(cell => cell.textContent));
}

function desktopSettings() {
    return within(screen.getByRole('complementary', { name: 'Step settings' }));
}

function runSample() {
    fireEvent.click(screen.getByRole('button', { name: 'Run sample' }));
}

describe('Pipelines sample preview and run history', () => {
    beforeEach(() => {
        useAppStore.setState({ lang: 'en' });
    });

    afterEach(() => {
        cleanup();
        useAppStore.setState(initialState, true);
    });

    it('labels the connection select independently of its options', () => {
        const onChange = vi.fn();
        render(<PipelineSelect
            label="Source connection"
            value="orders"
            options={[
                { value: 'orders', label: 'Orders PostgreSQL' },
                { value: 'analytics', label: 'Analytics PostgreSQL' },
            ]}
            onChange={onChange}
        />);
        const select = screen.getByLabelText('Source connection', { exact: true });
        expect(select).toBe(screen.getByRole('combobox', { name: /^Source connection$/ }));
        expect(select).toHaveValue('orders');
        fireEvent.change(select, { target: { value: 'analytics' } });
        expect(onChange).toHaveBeenCalledWith('analytics');
    });

    it('aggregates the fixture into the expected daily order counts and revenue', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });

        expect(previewRows()).toEqual([
            ['2026-12-01', '2', formatter.format(1_420_000)],
            ['2026-12-02', '2', formatter.format(1_960_000)],
            ['2026-12-03', '2', formatter.format(1_405_000)],
            ['2026-12-04', '2', formatter.format(2_480_000)],
            ['2026-12-05', '2', formatter.format(1_840_000)],
        ]);
    });

    it('shows cancelled orders when selected and recalculates revenue by channel', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });
        fireEvent.click(screen.getByRole('button', { name: 'Source data' }));
        expect(previewRows()).toHaveLength(12);

        fireEvent.click(screen.getByRole('button', { name: 'Filter orders' }));
        expect(previewRows()).toHaveLength(10);
        expect(screen.queryByText('DH-1003', { exact: true })).not.toBeInTheDocument();
        fireEvent.click(desktopSettings().getByRole('checkbox', { name: /Exclude cancelled orders/ }));
        expect(previewRows()).toHaveLength(12);
        expect(screen.getByText('DH-1003', { exact: true })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Aggregate' }));
        fireEvent.change(desktopSettings().getByRole('combobox', { name: /Group by/ }), { target: { value: 'channel' } });

        expect(previewRows()).toEqual([
            ['Website', '5', formatter.format(3_915_000)],
            ['Store', '4', formatter.format(3_560_000)],
            ['Marketplace', '3', formatter.format(2_510_000)],
        ]);
    });

    it('records the counts for each run without changing a previous run when options change', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });
        runSample();

        fireEvent.click(screen.getByRole('button', { name: 'Filter orders' }));
        fireEvent.click(desktopSettings().getByRole('checkbox', { name: /Exclude cancelled orders/ }));
        runSample();

        const history = within(screen.getByRole('region', { name: 'Data and runs' }));
        expect(history.getAllByText(/^Completed #/).map(item => item.textContent)).toEqual(['Completed #2', 'Completed #1']);
        expect(history.getByText('12 source rows · 12 retained rows · 5 output groups')).toBeInTheDocument();
        expect(history.getByText('12 source rows · 10 retained rows · 5 output groups')).toBeInTheDocument();
    });

    it('keeps the newest fifteen entries in the current session', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });
        const runButton = screen.getByRole('button', { name: 'Run sample' });

        for (let run = 0; run < 16; run += 1) {
            fireEvent.click(runButton);
        }

        const history = within(screen.getByRole('region', { name: 'Data and runs' }));
        expect(history.getAllByText(/^Completed #/)).toHaveLength(15);
        expect(history.getAllByText(/^Completed #/)[0]).toHaveTextContent('Completed #16');
        expect(history.queryByText('Completed #1', { exact: true })).not.toBeInTheDocument();
    });

    it('shows rejected orders and their reasons for the current filter', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });
        fireEvent.click(screen.getByRole('button', { name: /Rejected rows 2/ }));
        const rejected = within(screen.getByRole('table', { name: 'Rows rejected by the current configuration' }));
        expect(rejected.getAllByRole('row')).toHaveLength(3);
        expect(rejected.getByText('DH-1003')).toBeInTheDocument();
        expect(rejected.getByText('DH-1008')).toBeInTheDocument();
        expect(rejected.getAllByText('Cancelled')).toHaveLength(2);

        fireEvent.click(screen.getByRole('button', { name: 'Filter orders' }));
        fireEvent.click(desktopSettings().getByRole('checkbox', { name: /Exclude cancelled orders/ }));
        expect(screen.getByText('The filter retains all rows.')).toBeInTheDocument();
    });

    it('blocks the output on a failed quality rule and keeps an earlier run inspectable', () => {
        render(<PipelinesPage />, { wrapper: MemoryRouter });
        runSample();

        fireEvent.click(screen.getByRole('button', { name: 'Quality check' }));
        fireEvent.change(desktopSettings().getByRole('combobox', { name: 'Minimum retained rows' }), { target: { value: '11' } });
        runSample();

        const failed = within(screen.getByRole('region', { name: 'Run details #2' }));
        const trace = within(failed.getByRole('table', { name: 'Execution steps' }));
        expect(trace.getAllByRole('row')).toHaveLength(6);
        expect(trace.getByRole('row', { name: /Quality check/ })).toHaveTextContent('Failed');
        expect(trace.getByRole('row', { name: /Output table/ })).toHaveTextContent('Blocked');
        expect(failed.getByRole('status')).toHaveTextContent('10/11 required rows');
        expect(failed.queryByText('Run output', { exact: false })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Completed #1/ }));
        const previous = within(screen.getByRole('region', { name: 'Run details #1' }));
        fireEvent.click(previous.getByText('Run output (5)'));
        const output = within(previous.getByRole('table', { name: 'Saved output of this run' }));
        expect(output.getByRole('row', { name: /2026-12-02/ })).toHaveTextContent('1,960,000');
        expect(previous.getByText(/Minimum rows 1/)).toBeInTheDocument();
    });
});
