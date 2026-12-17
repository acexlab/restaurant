/** Premium 4: staff records, roles, shifts and attendance. */
import { premiumSetup, seedMenu, type Premium } from './premium-helpers';

let p: Premium;
const ids: Record<string, string> = {};
const api = (path: string) => `/api/v1/staff${path}`;

beforeAll(async () => {
  p = await premiumSetup('st', ['staff', 'delivery']);
});
afterAll(() => p?.close());

describe('Premium: staff', () => {
  it('keeps staff records with roles and filters by role', async () => {
    ids.anu = (await p.http().post(api('/members')).set(p.staff()).send({ fullName: 'Anu Joseph', role: 'Cashier', phone: '9846000011', monthlySalaryPaise: 1800000, joinedOn: '2026-01-05' }).expect(201)).body.id;
    ids.ravi = (await p.http().post(api('/members')).set(p.staff()).send({ fullName: 'Ravi K', role: 'Rider', phone: '9846000012' }).expect(201)).body.id;
    await p.http().post(api('/members')).set(p.staff()).send({ fullName: 'X', role: 'Cook', phone: '123' }).expect(400);
    expect((await p.http().get(api('/members')).set(p.staff()).expect(200)).body).toHaveLength(2);
    const riders = (await p.http().get(api('/members?role=rider')).set(p.staff()).expect(200)).body;
    expect(riders.map((m: { fullName: string }) => m.fullName)).toEqual(['Ravi K']);
  });

  it('schedules shifts and refuses overlaps, including overnight', async () => {
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.anu, date: '2026-12-20', startTime: '09:00', endTime: '17:00' }).expect(201);
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.anu, date: '2026-12-20', startTime: '16:00', endTime: '20:00' }).expect(409);
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.anu, date: '2026-12-20', startTime: '17:00', endTime: '22:00' }).expect(201);
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.ravi, date: '2026-12-20', startTime: '22:00', endTime: '02:00' }).expect(201);
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.ravi, date: '2026-12-20', startTime: '23:30', endTime: '23:45' }).expect(409);
    await p.http().post(api('/shifts')).set(p.staff()).send({ staffId: ids.ravi, date: '2026-12-20', startTime: '9:00', endTime: '10:00' }).expect(400);
    const week = (await p.http().get(api('/shifts?from=2026-12-14&to=2026-12-20')).set(p.staff()).expect(200)).body;
    expect(week.map((s: { staff: { fullName: string }; startTime: string }) => `${s.staff.fullName} ${s.startTime}`)).toEqual(['Anu Joseph 09:00', 'Anu Joseph 17:00', 'Ravi K 22:00']);
    await p.http().delete(api(`/shifts/${week[1].id}`)).set(p.staff()).expect(204);
  });

  it('records check-in and check-out once a day, publishes events and marks absences', async () => {
    await p.http().post(api(`/attendance/${ids.anu}/check-out`)).set(p.staff()).expect(409);
    await p.http().post(api(`/attendance/${ids.anu}/check-in`)).set(p.staff()).expect(200);
    await p.http().post(api(`/attendance/${ids.anu}/check-in`)).set(p.staff()).expect(409);
    const out = (await p.http().post(api(`/attendance/${ids.anu}/check-out`)).set(p.staff()).expect(200)).body;
    expect(out.status).toBe('PRESENT');
    await p.http().post(api(`/attendance/${ids.ravi}`)).set(p.staff()).send({ status: 'LEAVE', note: 'Wedding' }).expect(200);

    const register = (await p.http().get(api('/attendance')).set(p.staff()).expect(200)).body;
    expect(register.map((r: { fullName: string; attendance: { status: string } }) => [r.fullName, r.attendance.status])).toEqual([['Anu Joseph', 'PRESENT'], ['Ravi K', 'LEAVE']]);
    const events = await p.db.outboxEvent.findMany({ where: { tenantId: p.tenantId, sourceModule: 'staff' }, orderBy: { occurredAt: 'asc' } });
    expect(events.map((e) => e.eventName)).toEqual(['employee.checked_in', 'employee.checked_out']);

    const sum = (await p.http().get(api('/attendance/summary')).set(p.staff()).expect(200)).body.staff;
    expect(sum.find((s: { fullName: string }) => s.fullName === 'Ravi K')).toMatchObject({ present: 0, leave: 1 });
    expect(sum.find((s: { fullName: string }) => s.fullName === 'Anu Joseph')).toMatchObject({ present: 1, absent: 0 });
  });

  it('assigns a delivery rider straight from the staff records', async () => {
    const menu = await seedMenu(p, [{ name: 'Porotta', pricePaise: 3000 }]);
    const d = (await p.http().post('/api/v1/delivery/orders').set(p.staff())
      .send({ lines: [{ menuItemId: menu.Porotta, quantity: 2 }], customerName: 'Meera', customerPhone: '9846000099', address: 'MG Road, Thrissur' }).expect(201)).body;
    await p.http().post(`/api/v1/delivery/${d.orderId}/ready`).set(p.staff()).expect(200);
    await p.http().post(`/api/v1/delivery/${d.orderId}/assign`).set(p.staff()).send({ riderStaffId: ids.anu.replace(/.$/, '0') }).expect(400);
    const assigned = (await p.http().post(`/api/v1/delivery/${d.orderId}/assign`).set(p.staff()).send({ riderStaffId: ids.ravi }).expect(200)).body;
    expect(assigned).toMatchObject({ status: 'ASSIGNED', riderName: 'Ravi K', riderPhone: '9846000012', riderStaffId: ids.ravi });
  });
});
