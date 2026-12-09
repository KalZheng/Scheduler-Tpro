import { describe, it, expect, beforeEach } from 'vitest';

// In-memory localStorage & fetch polyfills installed before importing scheduler.ts
const storage = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, val: string) => {
      storage.set(key, String(val));
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
    clear: () => {
      storage.clear();
    }
  },
  configurable: true
});

globalThis.fetch = (async () => ({
  ok: false,
  status: 503,
  json: async () => ({})
})) as unknown as typeof fetch;

import type {
  Employee,
  WorkSchedule,
  WorkerAvailability,
  PunchEvent
} from '../scheduler';

describe('scheduler.ts end-to-end rename & quiet employeeId backfill', () => {
  beforeEach(() => {
    storage.clear();
  });

  it('quietly backfills employeeId on legacy records without altering existing fields, and cascades renames cleanly', async () => {
    const scheduler = await import('../scheduler');

    let latestEmployees: Employee[] = [];
    let latestSchedules: WorkSchedule[] = [];
    let latestAvails: WorkerAvailability[] = [];
    let latestOrder: string[] = [];
    let latestMarked: Record<string, boolean> = {};
    let latestPunches: PunchEvent[] = [];

    const unsubs = [
      scheduler.subscribeToEmployees((d) => { latestEmployees = d; }),
      scheduler.subscribeToSchedules((d) => { latestSchedules = d; }),
      scheduler.subscribeToAvailabilities((d) => { latestAvails = d; }),
      scheduler.subscribeToEmployeeOrder((d) => { latestOrder = d; }),
      scheduler.subscribeToMarkedEmptyCells((d) => { latestMarked = d; }),
      scheduler.subscribeToPunchEvents((d) => { latestPunches = d; })
    ];

    try {
      // 1. Create employees (gets unique UUID in local mode)
      const empYe = (await scheduler.addEmployee({
        name: '葉語澄',
        phone: '0911111111',
        status: '兼職夥伴',
        active: true,
        isNewcomer: true,
        trainedPositions: []
      })) as Employee;

      const empChen = (await scheduler.addEmployee({
        name: '陳育璇Jo',
        phone: '0922222222',
        status: '正式夥伴',
        active: true,
        trainedPositions: []
      })) as Employee;

      expect(empYe.id).toBeTruthy();
      expect(empYe.id).not.toBe(empChen.id);

      // 2. Insert legacy name-only records (NO employeeId — simulating existing production data)
      await scheduler.addSchedule({
        title: '葉語澄',
        employeeName: '葉語澄',
        date: '2026-12-01',
        workplace: '埔里酒廠門市',
        startTime: '09:00',
        endTime: '17:00',
        color: 'indigo',
        notes: '保留備註',
        managerNotes: '主管備註',
        markedBlue: true
      });

      await scheduler.addAvailability({
        employeeName: '葉語澄',
        date: '2026-12-01',
        workplace: '埔里酒廠門市',
        startTime: '09:00',
        endTime: '17:00',
        notes: '可配合',
        confirmed: true
      });

      // Add an orphaned legacy availability under old name '陳育璇' (not matching '陳育璇Jo')
      await scheduler.addAvailability({
        employeeName: '陳育璇',
        date: '2026-12-02',
        workplace: '埔里酒廠門市',
        startTime: '06:30',
        endTime: '15:30',
        notes: '舊名字登記'
      });

      await scheduler.addPunchEvent({
        employeeName: '葉語澄',
        workplace: '埔里酒廠門市',
        action: 'in',
        timestamp: '2026-12-01T01:00:00.000Z',
        date: '2026-12-01',
        timeStr: '09:00:00'
      });

      await scheduler.updateEmployeeOrder(['唐苡恩', '葉語澄', '陳育璇']);
      await scheduler.updateMarkedEmptyCells({ '葉語澄|2026-12-03': true });

      // 3. Run quiet backfill: should stamp ONLY unambiguous '葉語澄' records, leaving orphan '陳育璇' untouched
      const backfillRes = await scheduler.backfillEmployeeIdsQuietly(
        latestEmployees,
        latestSchedules,
        latestAvails
      );
      expect(backfillRes.schedulesStamped).toBe(1);
      expect(backfillRes.availabilitiesStamped).toBe(1);
      expect(backfillRes.punchEventsStamped).toBe(1);

      const stampedSched = latestSchedules.find(s => s.date === '2026-12-01');
      expect(stampedSched?.employeeId).toBe(empYe.id);
      // Verify all original fields remained completely intact
      expect(stampedSched?.startTime).toBe('09:00');
      expect(stampedSched?.endTime).toBe('17:00');
      expect(stampedSched?.managerNotes).toBe('主管備註');
      expect(stampedSched?.markedBlue).toBe(true);

      const orphanAvail = latestAvails.find(a => a.employeeName === '陳育璇');
      expect(orphanAvail?.employeeId).toBeUndefined();

      const stampedPunch = latestPunches.find(p => p.employeeName === '葉語澄');
      expect(stampedPunch?.employeeId).toBe(empYe.id);

      // 4. Rename '葉語澄' -> '葉語澄Ch' and cascade references
      await scheduler.updateEmployee(empYe.id, { name: '葉語澄Ch' });
      const renameRes = await scheduler.renameEmployeeReferences('葉語澄', '葉語澄Ch', empYe.id);

      expect(renameRes.schedulesUpdated).toBe(1);
      expect(renameRes.availabilitiesUpdated).toBe(1);
      expect(renameRes.punchEventsUpdated).toBe(1);
      expect(renameRes.orderUpdated).toBe(true);
      expect(renameRes.markedCellsUpdated).toBe(true);

      // Verify zero ghost rows remain and original row position (index 1) is preserved
      expect(latestSchedules.find(s => s.date === '2026-12-01')?.employeeName).toBe('葉語澄Ch');
      expect(latestSchedules.find(s => s.date === '2026-12-01')?.title).toBe('葉語澄Ch');
      expect(latestAvails.find(a => a.date === '2026-12-01')?.employeeName).toBe('葉語澄Ch');
      expect(latestPunches.find(p => p.date === '2026-12-01')?.employeeName).toBe('葉語澄Ch');
      expect(latestOrder).toEqual(['唐苡恩', '葉語澄Ch', '陳育璇']);
      expect(latestMarked).toEqual({ '葉語澄ch|2026-12-03': true });

      // 5. Merge orphan '陳育璇' -> '陳育璇Jo' (stamping empChen.id as well)
      const mergeRes = await scheduler.renameEmployeeReferences('陳育璇', '陳育璇Jo', empChen.id);
      expect(mergeRes.availabilitiesUpdated).toBe(1);
      expect(mergeRes.orderUpdated).toBe(true);

      const mergedAvail = latestAvails.find(a => a.date === '2026-12-02');
      expect(mergedAvail?.employeeName).toBe('陳育璇Jo');
      expect(mergedAvail?.employeeId).toBe(empChen.id);
      expect(latestOrder).toEqual(['唐苡恩', '葉語澄Ch', '陳育璇Jo']);
    } finally {
      unsubs.forEach(u => u());
    }
  });
});
