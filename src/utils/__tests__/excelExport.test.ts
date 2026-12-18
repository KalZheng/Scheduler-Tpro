import { describe, expect, it } from 'vitest';
import { generateExcelWorkbook } from '../excelExport';
import type { Employee, WorkSchedule } from '../../services/scheduler';

const baseEmployees: Employee[] = [
  {
    id: 'emp-1',
    name: '小明',
    phone: '0912345678',
    status: '兼職夥伴',
    active: true,
    trainedPositions: [],
    createdAt: 1
  }
];

const baseSchedules: WorkSchedule[] = [
  {
    id: 's1',
    title: '小明',
    employeeId: 'emp-1',
    employeeName: '小明',
    date: '2026-05-01',
    workplace: '埔里酒廠門市',
    startTime: '06:30',
    endTime: '14:30',
    color: 'emerald',
    workerNotes: '可支援開早',
    managerNotes: '帶新人',
    createdAt: 1
  },
  {
    id: 's2',
    title: '小明',
    employeeId: 'emp-1',
    employeeName: '小明',
    date: '2026-05-02',
    workplace: '埔里酒廠門市',
    startTime: '09:00',
    endTime: '17:00',
    color: 'emerald',
    workerNotes: '下午有課',
    createdAt: 2
  },
  {
    id: 's3',
    title: '小明',
    employeeId: 'emp-1',
    employeeName: '小明',
    date: '2026-05-03',
    workplace: '埔里酒廠門市',
    startTime: '10:00',
    endTime: '18:00',
    color: 'emerald',
    notes: '舊資料夥伴備註',
    createdAt: 3
  }
];

describe('generateExcelWorkbook includeWorkerComments option', () => {
  it('includes worker comments by default (includeWorkerComments = true)', () => {
    const result = generateExcelWorkbook({
      exportStartDate: '2026-05-01',
      exportEndDate: '2026-05-03',
      schedules: baseSchedules,
      availabilities: [],
      allEmployees: ['小明'],
      employees: baseEmployees,
      markedEmptyCells: {},
      getDayNote: () => '',
      includeWorkerComments: true
    });

    expect(result).not.toBeNull();
    const ws = result!.wb.Sheets['排班網格表'];
    expect(ws['B2']?.v).toBe('06:30-14:30\n(帶新人; 可支援開早)');
    expect(ws['C2']?.v).toBe('09:00-17:00\n(下午有課)');
    expect(ws['D2']?.v).toBe('10:00-18:00\n(舊資料夥伴備註)');
  });

  it('excludes worker comments while preserving manager notes when includeWorkerComments = false', () => {
    const result = generateExcelWorkbook({
      exportStartDate: '2026-05-01',
      exportEndDate: '2026-05-03',
      schedules: baseSchedules,
      availabilities: [],
      allEmployees: ['小明'],
      employees: baseEmployees,
      markedEmptyCells: {},
      getDayNote: () => '',
      includeWorkerComments: false
    });

    expect(result).not.toBeNull();
    const ws = result!.wb.Sheets['排班網格表'];
    expect(ws['B2']?.v).toBe('06:30-14:30\n(帶新人)');
    expect(ws['C2']?.v).toBe('09:00-17:00');
    expect(ws['D2']?.v).toBe('10:00-18:00');
  });
});
