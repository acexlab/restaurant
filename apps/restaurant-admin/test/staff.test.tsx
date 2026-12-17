import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { calls, fakeTenant, setRoutes } from './harness';

vi.mock('../app/(app)/tenant', () => ({ useTenant: () => fakeTenant() }));
import StaffScreen from '../app/(app)/_screens/staff';

const anu = { id: 'm1', fullName: 'Anu Joseph', role: 'Cashier', phone: '9846000011', isActive: true, monthlySalaryPaise: 1800000 };
const ravi = { id: 'm2', fullName: 'Ravi K', role: 'Rider', phone: null, isActive: true, monthlySalaryPaise: null };

describe('Staff', () => {
  beforeEach(() => setRoutes([
    [/members$/, [anu, ravi]],
    [/attendance$/, [
      { ...anu, shifts: [{ startTime: '09:00', endTime: '17:00' }], attendance: { status: 'PRESENT', checkInAt: '2026-12-17T03:30:00Z', checkOutAt: null } },
      { ...ravi, shifts: [], attendance: null },
    ]],
    [/shifts\?/, [{ id: 'sh1', staffId: 'm1', date: '2026-12-18', startTime: '09:00', endTime: '17:00', staff: { fullName: 'Anu Joseph', role: 'Cashier' } }]],
    [/attendance\/m\d\/check-(in|out)$/, {}],
    [/shifts$/, {}],
  ]));

  it("shows today's register and checks staff in and out", async () => {
    render(<StaffScreen />);
    expect(await screen.findByText('Anu Joseph')).toBeTruthy();
    expect(screen.getByText('09:00–17:00')).toBeTruthy();
    fireEvent.click(screen.getByText('Check out'));
    await waitFor(() => expect(calls.map((c) => c.path)).toContain('/staff/attendance/m1/check-out'));
    await waitFor(() => expect((screen.getByText('Check in') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Check in'));
    await waitFor(() => expect(calls.map((c) => c.path)).toContain('/staff/attendance/m2/check-in'));
  });

  it('plans a shift and lists the team', async () => {
    render(<StaffScreen />);
    await screen.findByText('Anu Joseph');
    fireEvent.click(screen.getByText('Shifts'));
    fireEvent.change(screen.getByLabelText('Staff'), { target: { value: 'm2' } });
    fireEvent.click(screen.getByText('Add'));
    await waitFor(() => expect(calls.find((c) => c.path === '/staff/shifts' && c.method === 'POST')?.body).toMatchObject({ staffId: 'm2', startTime: '09:00', endTime: '17:00' }));
    fireEvent.click(screen.getByText('Team'));
    expect(await screen.findByText('₹18,000.00')).toBeTruthy();
  });
});
