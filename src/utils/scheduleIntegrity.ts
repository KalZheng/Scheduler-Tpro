import type { Employee, PunchEvent, WorkSchedule, WorkerAvailability } from '../services/scheduler';
import { timeToMinutes } from './dateUtils';

export const normalizeEmployeeName = (name?: string): string => {
  return (name || '').trim().toLowerCase();
};

/**
 * Resolves an unambiguous Employee record by name (case-insensitive, trimmed).
 * If multiple employees share the same name, prefers a single active match; returns undefined if ambiguous.
 */
export const findEmployeeByName = (
  employees: Employee[],
  name?: string
): Employee | undefined => {
  const key = normalizeEmployeeName(name);
  if (!key) return undefined;
  const matches = employees.filter(e => normalizeEmployeeName(e.name) === key);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const activeMatches = matches.filter(e => e.active !== false);
    if (activeMatches.length === 1) return activeMatches[0];
  }
  return undefined;
};

/**
 * Matches a schedule/availability/punch record against an employee by employeeId first,
 * falling back to case-insensitive employeeName for legacy records without employeeId.
 */
export const matchesEmployee = (
  record: { employeeId?: string | null; employeeName?: string },
  target: { id?: string | null; name?: string }
): boolean => {
  if (record.employeeId && target.id) {
    return record.employeeId === target.id;
  }
  const targetKey = normalizeEmployeeName(target.name);
  if (!targetKey) return false;
  return normalizeEmployeeName(record.employeeName) === targetKey;
};

/**
 * Resolves the live canonical display name for a record that may have an employeeId.
 * Falls back to the record's stored employeeName for legacy records or deleted employees.
 */
export const resolveEmployeeDisplayName = (
  record: { employeeId?: string | null; employeeName?: string },
  employeesById: Map<string, Employee>
): string => {
  if (record.employeeId) {
    const emp = employeesById.get(record.employeeId);
    if (emp && emp.name.trim()) {
      return emp.name.trim();
    }
  }
  return (record.employeeName || '').trim();
};

export interface EmployeeIdBackfillPlan {
  schedulesToStamp: { id: string; employeeId: string; date?: string }[];
  availabilitiesToStamp: { id: string; employeeId: string; date?: string }[];
  punchEventsToStamp: { id: string; employeeId: string }[];
}

/**
 * Computes unambiguous legacy records (missing `employeeId`) that can be safely and quietly
 * upgraded to reference their Employee's immutable `id`.
 */
export const buildEmployeeIdBackfillPlan = (
  employees: Employee[],
  schedules: WorkSchedule[],
  availabilities: WorkerAvailability[],
  punchEvents: PunchEvent[] = []
): EmployeeIdBackfillPlan => {
  const nameToEmp = new Map<string, Employee>();
  const grouped = new Map<string, Employee[]>();
  for (const emp of employees) {
    const key = normalizeEmployeeName(emp.name);
    if (!key) continue;
    const list = grouped.get(key);
    if (list) list.push(emp);
    else grouped.set(key, [emp]);
  }
  for (const [key, list] of grouped.entries()) {
    if (list.length === 1) {
      nameToEmp.set(key, list[0]);
    } else {
      const activeList = list.filter(e => e.active !== false);
      if (activeList.length === 1) {
        nameToEmp.set(key, activeList[0]);
      }
    }
  }

  const schedulesToStamp: { id: string; employeeId: string; date?: string }[] = [];
  for (const s of schedules) {
    if (s.employeeId) continue;
    const emp = nameToEmp.get(normalizeEmployeeName(s.employeeName));
    if (emp) {
      schedulesToStamp.push({ id: s.id, employeeId: emp.id, date: s.date });
    }
  }

  const availabilitiesToStamp: { id: string; employeeId: string; date?: string }[] = [];
  for (const a of availabilities) {
    if (a.employeeId) continue;
    const emp = nameToEmp.get(normalizeEmployeeName(a.employeeName));
    if (emp) {
      availabilitiesToStamp.push({ id: a.id, employeeId: emp.id, date: a.date });
    }
  }

  const punchEventsToStamp: { id: string; employeeId: string }[] = [];
  for (const p of punchEvents) {
    if (p.employeeId) continue;
    const emp = nameToEmp.get(normalizeEmployeeName(p.employeeName));
    if (emp) {
      punchEventsToStamp.push({ id: p.id, employeeId: emp.id });
    }
  }

  return { schedulesToStamp, availabilitiesToStamp, punchEventsToStamp };
};

const toTimeInterval = (startTime: string, endTime: string): [number, number] => {
  const start = timeToMinutes(startTime);
  let end = timeToMinutes(endTime);
  if (end <= start) {
    end += 24 * 60;
  }
  return [start, end];
};

export const doShiftTimesOverlap = (
  startA: string,
  endA: string,
  startB: string,
  endB: string
): boolean => {
  if (!startA || !endA || !startB || !endB) return false;
  const [a1, a2] = toTimeInterval(startA, endA);
  const [b1, b2] = toTimeInterval(startB, endB);
  return Math.max(a1, b1) < Math.min(a2, b2);
};

export interface SameDayScheduleConflicts {
  sameDayShifts: WorkSchedule[];
  exactDuplicates: WorkSchedule[];
  overlappingShifts: WorkSchedule[];
}

export const findSameDayScheduleConflicts = (
  schedules: WorkSchedule[],
  employeeName: string,
  dateStr: string,
  startTime: string,
  endTime: string,
  excludeScheduleId?: string | null
): SameDayScheduleConflicts => {
  const empKey = normalizeEmployeeName(employeeName);
  if (!empKey || !dateStr) {
    return { sameDayShifts: [], exactDuplicates: [], overlappingShifts: [] };
  }

  const sameDayShifts = schedules.filter(
    s =>
      s.id !== excludeScheduleId &&
      normalizeEmployeeName(s.employeeName) === empKey &&
      s.date === dateStr
  );

  const exactDuplicates = sameDayShifts.filter(
    s => s.startTime === startTime && s.endTime === endTime
  );

  const overlappingShifts = sameDayShifts.filter(s =>
    doShiftTimesOverlap(s.startTime, s.endTime, startTime, endTime)
  );

  return { sameDayShifts, exactDuplicates, overlappingShifts };
};

/**
 * Finds redundant exact-duplicate WorkSchedules sharing the same
 * (normalized employeeName, date, startTime, endTime).
 * Keeps the richest / earliest record in each group and returns the extras to delete.
 */
export const findExactDuplicateSchedules = (schedules: WorkSchedule[]): WorkSchedule[] => {
  const groups = new Map<string, WorkSchedule[]>();
  for (const s of schedules) {
    const key = `${normalizeEmployeeName(s.employeeName)}|${s.date}|${s.startTime}|${s.endTime}`;
    const list = groups.get(key);
    if (list) {
      list.push(s);
    } else {
      groups.set(key, [s]);
    }
  }

  const scoreRecord = (s: WorkSchedule): number => {
    let score = 0;
    if (s.availabilityId) score += 4;
    if (s.markedBlue) score += 2;
    if ((s.managerNotes || '').trim()) score += 2;
    if ((s.workerNotes || '').trim()) score += 1;
    return score;
  };

  const duplicatesToRemove: WorkSchedule[] = [];
  for (const list of groups.values()) {
    if (list.length <= 1) continue;
    const sorted = [...list].sort((a, b) => {
      const scoreDiff = scoreRecord(b) - scoreRecord(a);
      if (scoreDiff !== 0) return scoreDiff;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
    duplicatesToRemove.push(...sorted.slice(1));
  }

  return duplicatesToRemove;
};

export interface OrphanedEmployeeRecord {
  orphanName: string;
  scheduleCount: number;
  availabilityCount: number;
  inEmployeeOrder: boolean;
  markedEmptyCellCount: number;
  suggestedTargetName: string | null;
}

/**
 * Finds employee names referenced in schedules, availabilities, employeeOrder, or markedEmptyCells
 * that no longer match any record in the `employees` collection (commonly caused by renaming an employee).
 */
export const findOrphanedEmployeeNames = (
  employees: Employee[],
  schedules: WorkSchedule[],
  availabilities: WorkerAvailability[],
  employeeOrder: string[] = [],
  markedEmptyCells: Record<string, boolean> = {}
): OrphanedEmployeeRecord[] => {
  const knownKeys = new Set(employees.map(e => normalizeEmployeeName(e.name)).filter(Boolean));
  const knownIds = new Set(employees.map(e => e.id).filter(Boolean));
  const activeEmployees = employees.filter(e => e.active !== false);

  const orphanMap = new Map<
    string,
    {
      displayName: string;
      scheduleCount: number;
      availabilityCount: number;
      inEmployeeOrder: boolean;
      markedEmptyCellCount: number;
    }
  >();

  const getOrCreate = (rawName: string) => {
    const trimmed = rawName.trim();
    const key = trimmed.toLowerCase();
    if (!key || knownKeys.has(key)) return null;
    let entry = orphanMap.get(key);
    if (!entry) {
      entry = {
        displayName: trimmed,
        scheduleCount: 0,
        availabilityCount: 0,
        inEmployeeOrder: false,
        markedEmptyCellCount: 0
      };
      orphanMap.set(key, entry);
    }
    return entry;
  };

  for (const s of schedules) {
    if (s.employeeId && knownIds.has(s.employeeId)) continue;
    const entry = getOrCreate(s.employeeName || '');
    if (entry) entry.scheduleCount++;
  }

  for (const a of availabilities) {
    if (a.employeeId && knownIds.has(a.employeeId)) continue;
    const entry = getOrCreate(a.employeeName || '');
    if (entry) entry.availabilityCount++;
  }

  for (const name of employeeOrder) {
    const entry = getOrCreate(name || '');
    if (entry) entry.inEmployeeOrder = true;
  }

  for (const [cellKey, isMarked] of Object.entries(markedEmptyCells || {})) {
    if (!isMarked) continue;
    const sepIdx = cellKey.lastIndexOf('|');
    if (sepIdx <= 0) continue;
    const rawName = cellKey.substring(0, sepIdx);
    const entry = getOrCreate(rawName);
    if (entry) entry.markedEmptyCellCount++;
  }

  const results: OrphanedEmployeeRecord[] = [];
  for (const [key, entry] of orphanMap.entries()) {
    const prefixMatches = activeEmployees.filter(emp => {
      const empKey = normalizeEmployeeName(emp.name);
      return empKey.startsWith(key) || key.startsWith(empKey);
    });
    const suggestedTargetName = prefixMatches.length === 1 ? prefixMatches[0].name.trim() : null;

    results.push({
      orphanName: entry.displayName,
      scheduleCount: entry.scheduleCount,
      availabilityCount: entry.availabilityCount,
      inEmployeeOrder: entry.inEmployeeOrder,
      markedEmptyCellCount: entry.markedEmptyCellCount,
      suggestedTargetName
    });
  }

  return results.sort((a, b) => a.orphanName.localeCompare(b.orphanName, 'zh-Hant'));
};

/**
 * Replaces `oldName` with `newName` (case-insensitive) in an employeeOrder list
 * and removes case-insensitive duplicates while preserving the earliest position.
 */
export const remapEmployeeOrder = (
  order: string[],
  oldName?: string,
  newName?: string
): string[] => {
  const oldKey = normalizeEmployeeName(oldName);
  const trimmedNew = (newName || '').trim();
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of order) {
    const trimmed = (raw || '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    const mapped = oldKey && key === oldKey ? trimmedNew : trimmed;
    if (!mapped) continue;
    const mappedKey = mapped.toLowerCase();
    if (!seen.has(mappedKey)) {
      seen.add(mappedKey);
      result.push(mapped);
    }
  }

  return result;
};

/**
 * Remaps keys of markedEmptyCells (`${empNameLower}|${dateStr}`) when renaming an employee.
 */
export const remapMarkedEmptyCells = (
  markedEmptyCells: Record<string, boolean>,
  oldName: string,
  newName: string
): { updated: Record<string, boolean>; changed: boolean } => {
  const oldKey = normalizeEmployeeName(oldName);
  const newKey = normalizeEmployeeName(newName);
  if (!oldKey || !newKey || oldKey === newKey) {
    return { updated: { ...markedEmptyCells }, changed: false };
  }

  const updated: Record<string, boolean> = {};
  let changed = false;

  for (const [cellKey, value] of Object.entries(markedEmptyCells || {})) {
    const sepIdx = cellKey.lastIndexOf('|');
    if (sepIdx > 0) {
      const empPart = cellKey.substring(0, sepIdx).trim().toLowerCase();
      const datePart = cellKey.substring(sepIdx + 1);
      if (empPart === oldKey) {
        changed = true;
        if (value) {
          updated[`${newKey}|${datePart}`] = true;
        }
        continue;
      }
    }
    if (value) {
      updated[cellKey] = true;
    }
  }

  return { updated, changed };
};
