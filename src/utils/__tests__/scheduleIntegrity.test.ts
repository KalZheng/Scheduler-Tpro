import { describe, it, expect } from 'vitest';
import type { Employee, WorkSchedule, WorkerAvailability } from '../../services/scheduler';
import {
  findEmployeeByName,
  matchesEmployee,
  resolveEmployeeDisplayName,
  buildEmployeeIdBackfillPlan,
  findSameDayScheduleConflicts,
  findExactDuplicateSchedules,
  findOrphanedEmployeeNames,
  remapEmployeeOrder,
  remapMarkedEmptyCells
} from '../scheduleIntegrity';

const makeSchedule = (overrides: Partial<WorkSchedule> = {}): WorkSchedule => ({
  id: overrides.id || 's1',
  title: overrides.employeeName || '葉語澄Ch',
  employeeName: overrides.employeeName || '葉語澄Ch',
  date: overrides.date || '2026-12-01',
  workplace: '埔里酒廠門市',
  startTime: overrides.startTime || '09:00',
  endTime: overrides.endTime || '17:00',
  color: 'indigo',
  createdAt: overrides.createdAt ?? 1000,
  ...overrides
});

const makeEmployee = (overrides: Partial<Employee> = {}): Employee => ({
  id: overrides.id || 'e1',
  name: overrides.name || '葉語澄Ch',
  phone: '0912345678',
  status: '兼職夥伴',
  active: true,
  trainedPositions: [],
  createdAt: 1000,
  ...overrides
});

const makeAvailability = (overrides: Partial<WorkerAvailability> = {}): WorkerAvailability => ({
  id: overrides.id || 'a1',
  employeeName: overrides.employeeName || '陳育璇',
  date: overrides.date || '2026-12-01',
  workplace: '埔里酒廠門市',
  startTime: '06:30',
  endTime: '15:30',
  createdAt: 1000,
  ...overrides
});

describe('scheduleIntegrity', () => {
  it('detects exact duplicates, overlaps, and respects excludeScheduleId', () => {
    const existing = [
      makeSchedule({ id: 's1', employeeName: '葉語澄Ch', date: '2026-12-01', startTime: '09:00', endTime: '17:00' }),
      makeSchedule({ id: 's2', employeeName: '葉語澄Ch', date: '2026-12-01', startTime: '10:00', endTime: '14:00' })
    ];

    const exact = findSameDayScheduleConflicts(existing, ' 葉語澄ch ', '2026-12-01', '09:00', '17:00');
    expect(exact.exactDuplicates).toHaveLength(1);
    expect(exact.sameDayShifts).toHaveLength(2);
    expect(exact.overlappingShifts).toHaveLength(2);

    const excluding = findSameDayScheduleConflicts(existing, '葉語澄Ch', '2026-12-01', '09:00', '17:00', 's1');
    expect(excluding.exactDuplicates).toHaveLength(0);
    expect(excluding.overlappingShifts).toHaveLength(1);

    const nonOverlap = findSameDayScheduleConflicts(existing, '葉語澄Ch', '2026-12-01', '17:00', '20:00');
    expect(nonOverlap.exactDuplicates).toHaveLength(0);
    expect(nonOverlap.overlappingShifts).toHaveLength(0);
    expect(nonOverlap.sameDayShifts).toHaveLength(2);
  });

  it('finds exact duplicate shifts and keeps the richest/earliest record', () => {
    const schedules = [
      makeSchedule({ id: 'a1', startTime: '09:00', endTime: '17:00', createdAt: 200 }),
      makeSchedule({ id: 'a2', startTime: '09:00', endTime: '17:00', availabilityId: 'avail-1', createdAt: 300 }),
      makeSchedule({ id: 'b1', startTime: '10:00', endTime: '14:00', createdAt: 100 }),
      makeSchedule({ id: 'b2', startTime: '10:00', endTime: '14:00', createdAt: 200 }),
      makeSchedule({ id: 'b3', startTime: '10:00', endTime: '14:00', createdAt: 300 })
    ];

    const dups = findExactDuplicateSchedules(schedules);
    const dupIds = dups.map(d => d.id).sort();
    expect(dupIds).toEqual(['a1', 'b2', 'b3']);
  });

  it('detects orphaned old employee names and suggests renamed active targets', () => {
    const employees = [
      makeEmployee({ id: 'e1', name: '葉語澄Ch', isNewcomer: true }),
      makeEmployee({ id: 'e2', name: '陳育璇Jo' }),
      makeEmployee({ id: 'e3', name: '唐苡恩' })
    ];
    const schedules = [
      makeSchedule({ id: 's1', employeeName: '葉語澄', date: '2026-12-10' }),
      makeSchedule({ id: 's2', employeeName: '葉語澄Ch', date: '2026-12-01' })
    ];
    const availabilities = [
      makeAvailability({ id: 'av1', employeeName: '陳育璇', date: '2026-12-01' }),
      makeAvailability({ id: 'av2', employeeName: '陳育璇', date: '2026-12-02' })
    ];
    const employeeOrder = ['唐苡恩', '葉語澄', '陳育璇'];
    const markedEmptyCells = { '葉語澄|2026-12-05': true };

    const orphans = findOrphanedEmployeeNames(
      employees,
      schedules,
      availabilities,
      employeeOrder,
      markedEmptyCells
    );

    expect(orphans).toHaveLength(2);
    const ye = orphans.find(o => o.orphanName === '葉語澄');
    const chen = orphans.find(o => o.orphanName === '陳育璇');

    expect(ye).toEqual({
      orphanName: '葉語澄',
      scheduleCount: 1,
      availabilityCount: 0,
      inEmployeeOrder: true,
      markedEmptyCellCount: 1,
      suggestedTargetName: '葉語澄Ch'
    });

    expect(chen).toEqual({
      orphanName: '陳育璇',
      scheduleCount: 0,
      availabilityCount: 2,
      inEmployeeOrder: true,
      markedEmptyCellCount: 0,
      suggestedTargetName: '陳育璇Jo'
    });
  });

  it('remaps employeeOrder in place and deduplicates case-insensitively', () => {
    const order = ['唐苡恩', '葉語澄', '陳育璇', '葉語澄Ch'];
    expect(remapEmployeeOrder(order, '葉語澄', '葉語澄Ch')).toEqual([
      '唐苡恩',
      '葉語澄Ch',
      '陳育璇'
    ]);
  });

  it('remaps markedEmptyCells keys when renaming an employee', () => {
    const cells = {
      '葉語澄|2026-12-01': true,
      '唐苡恩|2026-12-02': true
    };
    const { updated, changed } = remapMarkedEmptyCells(cells, '葉語澄', '葉語澄Ch');
    expect(changed).toBe(true);
    expect(updated).toEqual({
      '葉語澄ch|2026-12-01': true,
      '唐苡恩|2026-12-02': true
    });
  });

  it('matches and resolves employee display name by employeeId first, falling back to employeeName', () => {
    const emp = makeEmployee({ id: 'emp-1', name: '葉語澄Ch' });
    const byId = new Map([[emp.id, emp]]);

    // ID-linked record with stale stored name still matches and resolves to live canonical name
    const idLinked = makeSchedule({ id: 's1', employeeId: 'emp-1', employeeName: '葉語澄' });
    expect(matchesEmployee(idLinked, emp)).toBe(true);
    expect(resolveEmployeeDisplayName(idLinked, byId)).toBe('葉語澄Ch');

    // Legacy name-only record still matches by name and falls back to stored name
    const legacy = makeSchedule({ id: 's2', employeeName: '葉語澄Ch' });
    expect(matchesEmployee(legacy, emp)).toBe(true);
    expect(resolveEmployeeDisplayName(legacy, byId)).toBe('葉語澄Ch');

    // ID-linked record is never reported as an orphan even if stored name is stale
    const orphans = findOrphanedEmployeeNames([emp], [idLinked], [], [], {});
    expect(orphans).toHaveLength(0);
  });

  it('builds a safe quiet backfill plan only for unambiguous name matches missing employeeId', () => {
    const employees = [
      makeEmployee({ id: 'e1', name: '唐苡恩', active: true }),
      makeEmployee({ id: 'e2', name: '同名夥伴', active: true }),
      makeEmployee({ id: 'e3', name: '同名夥伴', active: true }),
      makeEmployee({ id: 'e4', name: '葉語澄Ch', active: true })
    ];
    const schedules = [
      makeSchedule({ id: 's1', employeeName: '唐苡恩' }), // unambiguous -> stamp e1
      makeSchedule({ id: 's2', employeeName: '唐苡恩', employeeId: 'e1' }), // already stamped -> skip
      makeSchedule({ id: 's3', employeeName: '同名夥伴' }), // ambiguous active -> skip
      makeSchedule({ id: 's4', employeeName: '葉語澄' }) // orphan old name -> skip
    ];
    const availabilities = [
      makeAvailability({ id: 'a1', employeeName: '葉語澄Ch' }) // unambiguous -> stamp e4
    ];

    expect(findEmployeeByName(employees, '同名夥伴')).toBeUndefined();
    expect(findEmployeeByName(employees, '唐苡恩')?.id).toBe('e1');

    const plan = buildEmployeeIdBackfillPlan(employees, schedules, availabilities);
    expect(plan.schedulesToStamp).toEqual([{ id: 's1', employeeId: 'e1', date: '2026-12-01' }]);
    expect(plan.availabilitiesToStamp).toEqual([{ id: 'a1', employeeId: 'e4', date: '2026-12-01' }]);
    expect(plan.punchEventsToStamp).toEqual([]);
  });
});
