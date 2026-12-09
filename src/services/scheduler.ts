import {
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  orderBy,
  setDoc,
  where,
  getDocs,
  getDoc,
  writeBatch
} from 'firebase/firestore';
import { db, isValidConfig } from '../firebase';
import {
  normalizeEmployeeName,
  remapEmployeeOrder,
  remapMarkedEmptyCells,
  buildEmployeeIdBackfillPlan
} from '../utils/scheduleIntegrity';

export interface WorkSchedule {
  id: string;
  title: string;
  employeeId?: string;
  employeeName: string;
  date: string; // "YYYY-MM-DD"
  workplace: string; // E.g., "台北總部"
  startTime: string; // "HH:MM"
  endTime: string;   // "HH:MM"
  color: string;     // e.g. "emerald", "indigo", "violet", "amber", "rose"
  notes?: string;
  workerNotes?: string;
  managerNotes?: string;
  createdAt: number;
  originalStartTime?: string | null;
  originalEndTime?: string | null;
  availabilityId?: string;
  markedBlue?: boolean;
  scheduleSource?: 'manual' | 'rule' | 'ai' | 'instant';
  shiftType?: '開早班' | '收班班' | '中段班' | '自訂班' | string;
}

export interface WorkerAvailability {
  id: string;
  employeeId?: string;
  employeeName: string;
  date: string; // "YYYY-MM-DD"
  workplace: string;
  startTime: string; // "HH:MM"
  endTime: string;   // "HH:MM"
  notes?: string;
  createdAt: number;
  confirmed?: boolean;
}

export interface StaffingTarget {
  id: string;
  hour: number; // 0 to 23
  targetCount: number;
  date?: string; // Optional specific date
  note?: string; // Optional custom daily note
}

export interface Employee {
  id: string;
  name: string;
  phone: string;
  status: '正式夥伴' | '兼職夥伴';
  active: boolean;
  isNewcomer?: boolean; // 新進夥伴
  isOverseasStudent?: boolean; // 僑外生 (勞動部規定每週工時上限 20 小時)
  isSpecialPartner?: boolean; // 儲備幹部 / 約聘夥伴 (排班優先序：正式夥伴 > 儲備/約聘 > 兼職夥伴；班次優先：8h -> 6h -> 4h)
  boundDeviceId?: string | null; // 打卡手機裝置綁定 Token (防止他人代打卡)
  boundDeviceUpdatedAt?: number | null;
  trainingPosition?: '餐吧' | 'POS機' | '後吧' | '收班' | '開早' | null; // 訓練中崗位 (最多一個)
  trainedPositions: ('餐吧' | 'POS機' | '後吧' | '收班' | '開早')[]; // 已受訓合格崗位 (可多選)
  certificates?: ('FBI' | '黃金吧檯手')[]; // 持有證照 (可多選)
  createdAt: number;
}

export const migrateEmployee = (emp: any): Employee => {
  let status = emp.status;
  let isOverseasStudent = !!emp.isOverseasStudent;
  let isSpecialPartner = !!emp.isSpecialPartner;
  if (status === '正式') status = '正式夥伴';
  if (status === '訓練') status = '兼職夥伴';
  if (status === '僑生兼職' || status === '僑外生' || status === '僑生') {
    status = '兼職夥伴';
    isOverseasStudent = true;
  }
  if (status === '儲備幹部' || status === '約聘夥伴' || status === '儲備幹部 / 約聘夥伴') {
    status = '兼職夥伴';
    isSpecialPartner = true;
  }
  if (status !== '正式夥伴' && status !== '兼職夥伴') {
    status = '兼職夥伴';
  }
  return {
    id: emp.id,
    name: emp.name || '',
    phone: emp.phone || '',
    status: status as '正式夥伴' | '兼職夥伴',
    active: emp.active !== false,
    isNewcomer: !!emp.isNewcomer,
    isOverseasStudent,
    isSpecialPartner,
    boundDeviceId: emp.boundDeviceId || null,
    boundDeviceUpdatedAt: emp.boundDeviceUpdatedAt || null,
    trainingPosition: emp.trainingPosition || null,
    trainedPositions: emp.trainedPositions || [],
    certificates: emp.certificates || [],
    createdAt: emp.createdAt || Date.now()
  };
};

// Local Storage & Local File DB fallback mechanism
let localListeners: ((schedules: WorkSchedule[]) => void)[] = [];
let localAvailabilityListeners: ((availabilities: WorkerAvailability[]) => void)[] = [];
let localStaffingTargetListeners: ((targets: StaffingTarget[]) => void)[] = [];
let localEmployeeListeners: ((employees: Employee[]) => void)[] = [];
let localDeadlineDayListeners: ((day: number) => void)[] = [];
let localStartDayListeners: ((day: number) => void)[] = [];
let localOperatingStartTimeListeners: ((time: string) => void)[] = [];
let localOperatingEndTimeListeners: ((time: string) => void)[] = [];
let localShiftMorningStartListeners: ((time: string) => void)[] = [];
let localShiftMorningEndListeners: ((time: string) => void)[] = [];
let localShiftEveningStartListeners: ((time: string) => void)[] = [];
let localShiftEveningEndListeners: ((time: string) => void)[] = [];
let localShiftPresetsListeners: ((presets: ShiftPreset[]) => void)[] = [];
let localEmployeeOrderListeners: ((order: string[]) => void)[] = [];
let localMonthlyRevenuesListeners: ((revenues: Record<number, number>) => void)[] = [];
let localRevenueStaffRulesListeners: ((rules: RevenueStaffRules) => void)[] = [];
let localMarkedEmptyCellsListeners: ((markedCells: Record<string, boolean>) => void)[] = [];
let localErpDaysListeners: ((days: number[]) => void)[] = [];
let localPtAvailModeListeners: ((mode: PtAvailMode) => void)[] = [];
let localFilenamePrefixListeners: ((prefix: string) => void)[] = [];
let localAllowMonthSwitchListeners: ((allowed: boolean) => void)[] = [];
let localStaffingDemandListeners: ((config: StaffingDemandConfig) => void)[] = [];

export type PtAvailMode = 'static' | 'flex';

export interface ShiftPreset {
  name: string;
  startTime: string;
  endTime: string;
}

export interface StaffingDemandConfig {
  operatingStartTimeWeekend: string;
  operatingEndTimeWeekend: string;
  openingStaffCount: number;
  closingStaffCount: number;
  peakStartTime: string;
  peakEndTime: string;
  weekdayMaxStaff: number;
  weekendMaxStaff: number;
}

export const DEFAULT_STAFFING_DEMAND_CONFIG: StaffingDemandConfig = {
  operatingStartTimeWeekend: '06:30',
  operatingEndTimeWeekend: '18:30',
  openingStaffCount: 2,
  closingStaffCount: 2,
  peakStartTime: '11:30',
  peakEndTime: '13:30',
  weekdayMaxStaff: 3,
  weekendMaxStaff: 4
};

export interface RevenueStaffRules {
  tier1Limit: number;
  tier2Limit: number;
  tier3Limit: number;
  tier1Staff: number;
  tier2Staff: number;
  tier3Staff: number;
  tier4Staff: number;
  incrementAmount: number;
  maxStaff: number;
}

interface DbSchema {
  schedules: WorkSchedule[];
  availabilities: WorkerAvailability[];
  staffingTargets: StaffingTarget[];
  employees: Employee[];
  deadlineDay?: number;
  startDay?: number;
  allowMonthSwitch?: boolean;
  operatingStartTime?: string;
  operatingEndTime?: string;
  operatingStartTimeWeekend?: string;
  operatingEndTimeWeekend?: string;
  openingStaffCount?: number;
  closingStaffCount?: number;
  peakStartTime?: string;
  peakEndTime?: string;
  weekdayMaxStaff?: number;
  weekendMaxStaff?: number;
  shiftMorningStart?: string;
  shiftMorningEnd?: string;
  shiftEveningStart?: string;
  shiftEveningEnd?: string;
  shiftPresets?: ShiftPreset[];
  employeeOrder?: string[];
  monthlyRevenues?: Record<string, number>;
  revenueStaffRules?: RevenueStaffRules;
  markedEmptyCells?: Record<string, boolean>;
  erpDays?: number[];
  ptAvailMode?: PtAvailMode;
  filenamePrefix?: string;
}

const inMemoryDb: DbSchema = {
  schedules: [],
  availabilities: [],
  staffingTargets: [],
  employees: [],
  deadlineDay: 20,
  startDay: 15,
  allowMonthSwitch: false,
  operatingStartTime: '06:30',
  operatingEndTime: '18:00',
  operatingStartTimeWeekend: '06:30',
  operatingEndTimeWeekend: '18:30',
  openingStaffCount: 2,
  closingStaffCount: 2,
  peakStartTime: '11:30',
  peakEndTime: '13:30',
  weekdayMaxStaff: 3,
  weekendMaxStaff: 4,
  shiftMorningStart: '06:30',
  shiftMorningEnd: '15:30',
  shiftEveningStart: '08:30',
  shiftEveningEnd: '17:30',
  shiftPresets: [
    { name: '早班', startTime: '06:30', endTime: '15:30' },
    { name: '晚班', startTime: '08:30', endTime: '17:30' }
  ],
  employeeOrder: [],
  monthlyRevenues: {},
  revenueStaffRules: {
    tier1Limit: 1500,
    tier2Limit: 2500,
    tier3Limit: 3500,
    tier1Staff: 2,
    tier2Staff: 3,
    tier3Staff: 4,
    tier4Staff: 5,
    incrementAmount: 1000,
    maxStaff: 8
  },
  markedEmptyCells: {},
  erpDays: [1, 3, 5],
  ptAvailMode: 'static',
  filenamePrefix: ''
};

const loadedMonths = new Set<string>();

const getLocalSchedules = (): WorkSchedule[] => {
  const data = localStorage.getItem('weekly_work_schedules');
  if (!data) return [];
  try {
    const list = JSON.parse(data) as WorkSchedule[];
    return list.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
};

const getLocalAvailabilities = (): WorkerAvailability[] => {
  const data = localStorage.getItem('weekly_worker_availabilities');
  if (!data) return [];
  try {
    const list = JSON.parse(data) as WorkerAvailability[];
    return list.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
};

const getLocalStaffingTargets = (): StaffingTarget[] => {
  const data = localStorage.getItem('hourly_staffing_targets');
  if (!data) return [];
  try {
    return JSON.parse(data) as StaffingTarget[];
  } catch {
    return [];
  }
};

const getLocalEmployees = (): Employee[] => {
  const data = localStorage.getItem('employees_list');
  if (!data) return [];
  try {
    const list = JSON.parse(data) as any[];
    return list.map(migrateEmployee).sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
};

const getLocalDeadlineDay = (): number => {
  const data = localStorage.getItem('scheduler_deadline_day');
  if (!data) return 20;
  const num = parseInt(data, 10);
  return isNaN(num) ? 20 : num;
};

const getLocalStartDay = (): number => {
  const data = localStorage.getItem('scheduler_start_day');
  if (!data) return 15;
  const num = parseInt(data, 10);
  return isNaN(num) ? 15 : num;
};

const getLocalOperatingStartTime = (): string => {
  return localStorage.getItem('scheduler_operating_start_time') || '06:30';
};

const getLocalOperatingEndTime = (): string => {
  return localStorage.getItem('scheduler_operating_end_time') || '20:00';
};

const getLocalShiftMorningStart = (): string => {
  return localStorage.getItem('scheduler_shift_morning_start') || '06:30';
};

const getLocalShiftMorningEnd = (): string => {
  return localStorage.getItem('scheduler_shift_morning_end') || '15:30';
};

const getLocalShiftEveningEnd = (): string => {
  return localStorage.getItem('scheduler_shift_evening_end') || '17:30';
};

const getLocalShiftPresets = (): ShiftPreset[] => {
  const data = localStorage.getItem('scheduler_shift_presets');
  if (!data) {
    return [
      { name: '早班', startTime: '06:30', endTime: '15:30' },
      { name: '晚班', startTime: '08:30', endTime: '17:30' }
    ];
  }
  try {
    return JSON.parse(data);
  } catch {
    return [
      { name: '早班', startTime: '06:30', endTime: '15:30' },
      { name: '晚班', startTime: '08:30', endTime: '17:30' }
    ];
  }
};

const getLocalErpDays = (): number[] => {
  const data = localStorage.getItem('scheduler_erp_days');
  if (!data) return [1, 3, 5];
  try {
    return JSON.parse(data);
  } catch {
    return [1, 3, 5];
  }
};

// Sync and merge data of a specific month into memory
export const syncActiveMonth = async (monthStr: string) => {
  if (isValidConfig && db) return; // Skip if Cloud DB is enabled

  try {
    const res = await fetch(`/api/db?month=${monthStr}`);
    if (res.ok) {
      loadedMonths.add(monthStr);
      const data = await res.json();

      // Merge month schedules (replace existing for this month)
      inMemoryDb.schedules = [
        ...inMemoryDb.schedules.filter(s => s.date.substring(0, 7) !== monthStr),
        ...(data.schedules || [])
      ].sort((a, b) => b.createdAt - a.createdAt);

      // Merge month availabilities (replace existing for this month)
      inMemoryDb.availabilities = [
        ...inMemoryDb.availabilities.filter(a => a.date.substring(0, 7) !== monthStr),
        ...(data.availabilities || [])
      ].sort((a, b) => b.createdAt - a.createdAt);

      // Merge staffing targets
      const otherMonthsTargets = inMemoryDb.staffingTargets.filter(t => t.date && t.date.substring(0, 7) !== monthStr);
      inMemoryDb.staffingTargets = [
        ...otherMonthsTargets,
        ...(data.staffingTargets || [])
      ];

      // Merge employees
      inMemoryDb.employees = (data.employees || []).map(migrateEmployee);

      // Merge deadlineDay & startDay
      if (data.deadlineDay !== undefined) {
        inMemoryDb.deadlineDay = data.deadlineDay;
      }
      if (data.startDay !== undefined) {
        inMemoryDb.startDay = data.startDay;
      }
      if (data.operatingStartTime !== undefined) {
        inMemoryDb.operatingStartTime = data.operatingStartTime;
      }
      if (data.operatingEndTime !== undefined) {
        inMemoryDb.operatingEndTime = data.operatingEndTime;
      }
      if (data.shiftMorningStart !== undefined) {
        inMemoryDb.shiftMorningStart = data.shiftMorningStart;
      }
      if (data.shiftMorningEnd !== undefined) {
        inMemoryDb.shiftMorningEnd = data.shiftMorningEnd;
      }
      if (data.shiftEveningStart !== undefined) {
        inMemoryDb.shiftEveningStart = data.shiftEveningStart;
      }
      if (data.shiftEveningEnd !== undefined) {
        inMemoryDb.shiftEveningEnd = data.shiftEveningEnd;
      }
      if (data.shiftPresets !== undefined) {
        inMemoryDb.shiftPresets = data.shiftPresets;
      }
      if (data.employeeOrder !== undefined) {
        inMemoryDb.employeeOrder = data.employeeOrder;
      }
      if (data.monthlyRevenues !== undefined) {
        inMemoryDb.monthlyRevenues = data.monthlyRevenues;
      }
      if (data.revenueStaffRules !== undefined) {
        inMemoryDb.revenueStaffRules = data.revenueStaffRules;
      }
      if (data.erpDays !== undefined) {
        inMemoryDb.erpDays = data.erpDays;
      }
      if (data.filenamePrefix !== undefined) {
        inMemoryDb.filenamePrefix = data.filenamePrefix;
      }
      if (data.operatingStartTimeWeekend !== undefined) {
        inMemoryDb.operatingStartTimeWeekend = data.operatingStartTimeWeekend;
      }
      if (data.operatingEndTimeWeekend !== undefined) {
        inMemoryDb.operatingEndTimeWeekend = data.operatingEndTimeWeekend;
      }
      if (data.openingStaffCount !== undefined) {
        inMemoryDb.openingStaffCount = data.openingStaffCount;
      }
      if (data.closingStaffCount !== undefined) {
        inMemoryDb.closingStaffCount = data.closingStaffCount;
      }
      if (data.peakStartTime !== undefined) {
        inMemoryDb.peakStartTime = data.peakStartTime;
      }
      if (data.peakEndTime !== undefined) {
        inMemoryDb.peakEndTime = data.peakEndTime;
      }
      if (data.weekdayMaxStaff !== undefined) {
        inMemoryDb.weekdayMaxStaff = data.weekdayMaxStaff;
      }
      if (data.weekendMaxStaff !== undefined) {
        inMemoryDb.weekendMaxStaff = data.weekendMaxStaff;
      }

      // Update LocalStorage backup
      localStorage.setItem('weekly_work_schedules', JSON.stringify(inMemoryDb.schedules));
      localStorage.setItem('weekly_worker_availabilities', JSON.stringify(inMemoryDb.availabilities));
      localStorage.setItem('hourly_staffing_targets', JSON.stringify(inMemoryDb.staffingTargets));
      localStorage.setItem('employees_list', JSON.stringify(inMemoryDb.employees));
      localStorage.setItem('scheduler_deadline_day', (inMemoryDb.deadlineDay || 20).toString());
      localStorage.setItem('scheduler_start_day', (inMemoryDb.startDay || 15).toString());
      localStorage.setItem('scheduler_operating_start_time', inMemoryDb.operatingStartTime || '06:30');
      localStorage.setItem('scheduler_operating_end_time', inMemoryDb.operatingEndTime || '20:00');
      localStorage.setItem('scheduler_shift_morning_start', inMemoryDb.shiftMorningStart || '06:30');
      localStorage.setItem('scheduler_shift_morning_end', inMemoryDb.shiftMorningEnd || '15:30');
      localStorage.setItem('scheduler_shift_evening_start', inMemoryDb.shiftEveningStart || '08:30');
      localStorage.setItem('scheduler_shift_evening_end', inMemoryDb.shiftEveningEnd || '17:30');
      localStorage.setItem('scheduler_shift_presets', JSON.stringify(inMemoryDb.shiftPresets || []));
      localStorage.setItem('scheduler_employee_order', JSON.stringify(inMemoryDb.employeeOrder || []));
      localStorage.setItem('monthly_revenue_data', JSON.stringify(inMemoryDb.monthlyRevenues || {}));
      localStorage.setItem('revenue_staff_rules', JSON.stringify(inMemoryDb.revenueStaffRules || {}));
      localStorage.setItem('scheduler_erp_days', JSON.stringify(inMemoryDb.erpDays || [1, 3, 5]));
      localStorage.setItem('scheduler_filename_prefix', inMemoryDb.filenamePrefix || '');
      localStorage.setItem('scheduler_staffing_demand_config', JSON.stringify({
        operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
        operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
        openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
        closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
        peakStartTime: inMemoryDb.peakStartTime || '11:30',
        peakEndTime: inMemoryDb.peakEndTime || '13:30',
        weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
        weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
      }));

      // Trigger all active UI listeners
      localListeners.forEach(listener => listener([...inMemoryDb.schedules]));
      localAvailabilityListeners.forEach(listener => listener([...inMemoryDb.availabilities]));
      localStaffingTargetListeners.forEach(listener => listener([...inMemoryDb.staffingTargets]));
      localEmployeeListeners.forEach(listener => listener([...inMemoryDb.employees]));
      localDeadlineDayListeners.forEach(listener => listener(inMemoryDb.deadlineDay || 20));
      localStartDayListeners.forEach(listener => listener(inMemoryDb.startDay || 15));
      localOperatingStartTimeListeners.forEach(listener => listener(inMemoryDb.operatingStartTime || '06:30'));
      localOperatingEndTimeListeners.forEach(listener => listener(inMemoryDb.operatingEndTime || '20:00'));
      localShiftMorningStartListeners.forEach(listener => listener(inMemoryDb.shiftMorningStart || '06:30'));
      localShiftMorningEndListeners.forEach(listener => listener(inMemoryDb.shiftMorningEnd || '15:30'));
      localShiftEveningStartListeners.forEach(listener => listener(inMemoryDb.shiftEveningStart || '08:30'));
      localShiftEveningEndListeners.forEach(listener => listener(inMemoryDb.shiftEveningEnd || '17:30'));
      localShiftPresetsListeners.forEach(listener => listener(inMemoryDb.shiftPresets || []));
      localEmployeeOrderListeners.forEach(listener => listener(inMemoryDb.employeeOrder || []));
      localErpDaysListeners.forEach(listener => listener(inMemoryDb.erpDays || [1, 3, 5]));
      localFilenamePrefixListeners.forEach(listener => listener(inMemoryDb.filenamePrefix || ''));
      localAllowMonthSwitchListeners.forEach(listener => listener(inMemoryDb.allowMonthSwitch || false));
      localStaffingDemandListeners.forEach(listener => listener({
        operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
        operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
        openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
        closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
        peakStartTime: inMemoryDb.peakStartTime || '11:30',
        peakEndTime: inMemoryDb.peakEndTime || '13:30',
        weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
        weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
      }));
      localMonthlyRevenuesListeners.forEach(listener => {
        const revenues: Record<number, number> = {};
        if (inMemoryDb.monthlyRevenues) {
          Object.entries(inMemoryDb.monthlyRevenues).forEach(([k, v]) => {
            revenues[Number(k)] = Number(v);
          });
        }
        listener(revenues);
      });
      localRevenueStaffRulesListeners.forEach(listener => listener(inMemoryDb.revenueStaffRules || {
        tier1Limit: 1500,
        tier2Limit: 2500,
        tier3Limit: 3500,
        tier1Staff: 2,
        tier2Staff: 3,
        tier3Staff: 4,
        tier4Staff: 5,
        incrementAmount: 1000,
        maxStaff: 8
      }));
    }
  } catch (e) {
    console.error(`Failed to sync month data for ${monthStr}:`, e);
  }
};

const loadFileDb = async () => {
  // Load current month on startup
  const monthStr = new Date().toISOString().substring(0, 7);
  try {
    const res = await fetch(`/api/db?month=${monthStr}`);
    if (res.ok) {
      loadedMonths.add(monthStr);
      const data = await res.json();
      inMemoryDb.schedules = data.schedules || [];
      inMemoryDb.availabilities = data.availabilities || [];
      inMemoryDb.staffingTargets = data.staffingTargets || [];
      inMemoryDb.employees = (data.employees || []).map(migrateEmployee);
      if (data.deadlineDay !== undefined) {
        inMemoryDb.deadlineDay = data.deadlineDay;
      }
      if (data.startDay !== undefined) {
        inMemoryDb.startDay = data.startDay;
      }
      if (data.operatingStartTime !== undefined) {
        inMemoryDb.operatingStartTime = data.operatingStartTime;
      }
      if (data.operatingEndTime !== undefined) {
        inMemoryDb.operatingEndTime = data.operatingEndTime;
      }
      if (data.shiftMorningStart !== undefined) {
        inMemoryDb.shiftMorningStart = data.shiftMorningStart;
      }
      if (data.shiftMorningEnd !== undefined) {
        inMemoryDb.shiftMorningEnd = data.shiftMorningEnd;
      }
      if (data.shiftEveningStart !== undefined) {
        inMemoryDb.shiftEveningStart = data.shiftEveningStart;
      }
      if (data.shiftEveningEnd !== undefined) {
        inMemoryDb.shiftEveningEnd = data.shiftEveningEnd;
      }
      if (data.shiftPresets !== undefined) {
        inMemoryDb.shiftPresets = data.shiftPresets;
      }
      if (data.employeeOrder !== undefined) {
        inMemoryDb.employeeOrder = data.employeeOrder;
      }
      if (data.monthlyRevenues !== undefined) {
        inMemoryDb.monthlyRevenues = data.monthlyRevenues;
      }
      if (data.revenueStaffRules !== undefined) {
        inMemoryDb.revenueStaffRules = data.revenueStaffRules;
      }
      if (data.filenamePrefix !== undefined) {
        inMemoryDb.filenamePrefix = data.filenamePrefix;
      }
      if (data.operatingStartTimeWeekend !== undefined) {
        inMemoryDb.operatingStartTimeWeekend = data.operatingStartTimeWeekend;
      }
      if (data.operatingEndTimeWeekend !== undefined) {
        inMemoryDb.operatingEndTimeWeekend = data.operatingEndTimeWeekend;
      }
      if (data.openingStaffCount !== undefined) {
        inMemoryDb.openingStaffCount = data.openingStaffCount;
      }
      if (data.closingStaffCount !== undefined) {
        inMemoryDb.closingStaffCount = data.closingStaffCount;
      }
      if (data.peakStartTime !== undefined) {
        inMemoryDb.peakStartTime = data.peakStartTime;
      }
      if (data.peakEndTime !== undefined) {
        inMemoryDb.peakEndTime = data.peakEndTime;
      }
      if (data.weekdayMaxStaff !== undefined) {
        inMemoryDb.weekdayMaxStaff = data.weekdayMaxStaff;
      }
      if (data.weekendMaxStaff !== undefined) {
        inMemoryDb.weekendMaxStaff = data.weekendMaxStaff;
      }
      // Update local storage backup
      localStorage.setItem('weekly_work_schedules', JSON.stringify(inMemoryDb.schedules));
      localStorage.setItem('weekly_worker_availabilities', JSON.stringify(inMemoryDb.availabilities));
      localStorage.setItem('hourly_staffing_targets', JSON.stringify(inMemoryDb.staffingTargets));
      localStorage.setItem('employees_list', JSON.stringify(inMemoryDb.employees));
      localStorage.setItem('scheduler_deadline_day', (inMemoryDb.deadlineDay || 20).toString());
      localStorage.setItem('scheduler_start_day', (inMemoryDb.startDay || 15).toString());
      localStorage.setItem('scheduler_operating_start_time', inMemoryDb.operatingStartTime || '06:30');
      localStorage.setItem('scheduler_operating_end_time', inMemoryDb.operatingEndTime || '20:00');
      localStorage.setItem('scheduler_shift_morning_start', inMemoryDb.shiftMorningStart || '06:30');
      localStorage.setItem('scheduler_shift_morning_end', inMemoryDb.shiftMorningEnd || '15:30');
      localStorage.setItem('scheduler_shift_evening_start', inMemoryDb.shiftEveningStart || '08:30');
      localStorage.setItem('scheduler_shift_evening_end', inMemoryDb.shiftEveningEnd || '17:30');
      localStorage.setItem('scheduler_shift_presets', JSON.stringify(inMemoryDb.shiftPresets || []));
      localStorage.setItem('scheduler_employee_order', JSON.stringify(inMemoryDb.employeeOrder || []));
      localStorage.setItem('monthly_revenue_data', JSON.stringify(inMemoryDb.monthlyRevenues || {}));
      localStorage.setItem('revenue_staff_rules', JSON.stringify(inMemoryDb.revenueStaffRules || {}));
      localStorage.setItem('scheduler_filename_prefix', inMemoryDb.filenamePrefix || '');
      localStorage.setItem('scheduler_staffing_demand_config', JSON.stringify({
        operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
        operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
        openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
        closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
        peakStartTime: inMemoryDb.peakStartTime || '11:30',
        peakEndTime: inMemoryDb.peakEndTime || '13:30',
        weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
        weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
      }));
    } else {
      throw new Error("Local DB API response not OK");
    }
  } catch (e) {
    console.warn("Could not load from local file DB, falling back to LocalStorage:", e);
    inMemoryDb.schedules = getLocalSchedules();
    inMemoryDb.availabilities = getLocalAvailabilities();
    inMemoryDb.staffingTargets = getLocalStaffingTargets();
    inMemoryDb.employees = getLocalEmployees();
    inMemoryDb.deadlineDay = getLocalDeadlineDay();
    inMemoryDb.startDay = getLocalStartDay();
    inMemoryDb.operatingStartTime = getLocalOperatingStartTime();
    inMemoryDb.operatingEndTime = getLocalOperatingEndTime();
    inMemoryDb.shiftMorningStart = getLocalShiftMorningStart();
    inMemoryDb.shiftMorningEnd = getLocalShiftMorningEnd();
    inMemoryDb.shiftEveningStart = localStorage.getItem('scheduler_shift_evening_start') || '08:30';
    inMemoryDb.shiftEveningEnd = getLocalShiftEveningEnd();
    inMemoryDb.shiftPresets = getLocalShiftPresets();
    inMemoryDb.erpDays = getLocalErpDays();
    inMemoryDb.filenamePrefix = localStorage.getItem('scheduler_filename_prefix') || '';
    try {
      const demandData = JSON.parse(localStorage.getItem('scheduler_staffing_demand_config') || '{}');
      if (demandData.operatingStartTimeWeekend) inMemoryDb.operatingStartTimeWeekend = demandData.operatingStartTimeWeekend;
      if (demandData.operatingEndTimeWeekend) inMemoryDb.operatingEndTimeWeekend = demandData.operatingEndTimeWeekend;
      if (demandData.openingStaffCount !== undefined) inMemoryDb.openingStaffCount = demandData.openingStaffCount;
      if (demandData.closingStaffCount !== undefined) inMemoryDb.closingStaffCount = demandData.closingStaffCount;
      if (demandData.peakStartTime) inMemoryDb.peakStartTime = demandData.peakStartTime;
      if (demandData.peakEndTime) inMemoryDb.peakEndTime = demandData.peakEndTime;
      if (demandData.weekdayMaxStaff !== undefined) inMemoryDb.weekdayMaxStaff = demandData.weekdayMaxStaff;
      if (demandData.weekendMaxStaff !== undefined) inMemoryDb.weekendMaxStaff = demandData.weekendMaxStaff;
    } catch {
      // ignore
    }
    try {
      inMemoryDb.employeeOrder = JSON.parse(localStorage.getItem('scheduler_employee_order') || '[]');
    } catch {
      inMemoryDb.employeeOrder = [];
    }
    try {
      inMemoryDb.monthlyRevenues = JSON.parse(localStorage.getItem('monthly_revenue_data') || '{}');
    } catch {
      inMemoryDb.monthlyRevenues = {};
    }
    try {
      inMemoryDb.revenueStaffRules = JSON.parse(localStorage.getItem('revenue_staff_rules') || '{}');
    } catch {
      inMemoryDb.revenueStaffRules = undefined;
    }
  } finally {
    // Notify all active listeners of loaded values
    localListeners.forEach(listener => listener([...inMemoryDb.schedules]));
    localAvailabilityListeners.forEach(listener => listener([...inMemoryDb.availabilities]));
    localStaffingTargetListeners.forEach(listener => listener([...inMemoryDb.staffingTargets]));
    localEmployeeListeners.forEach(listener => listener([...inMemoryDb.employees]));
    localDeadlineDayListeners.forEach(listener => listener(inMemoryDb.deadlineDay || 20));
    localStartDayListeners.forEach(listener => listener(inMemoryDb.startDay || 15));
    localOperatingStartTimeListeners.forEach(listener => listener(inMemoryDb.operatingStartTime || '06:30'));
    localOperatingEndTimeListeners.forEach(listener => listener(inMemoryDb.operatingEndTime || '20:00'));
    localShiftMorningStartListeners.forEach(listener => listener(inMemoryDb.shiftMorningStart || '06:30'));
    localShiftMorningEndListeners.forEach(listener => listener(inMemoryDb.shiftMorningEnd || '15:30'));
    localShiftEveningStartListeners.forEach(listener => listener(inMemoryDb.shiftEveningStart || '08:30'));
    localShiftEveningEndListeners.forEach(listener => listener(inMemoryDb.shiftEveningEnd || '17:30'));
    localShiftPresetsListeners.forEach(listener => listener(inMemoryDb.shiftPresets || []));
    localEmployeeOrderListeners.forEach(listener => listener(inMemoryDb.employeeOrder || []));
    localFilenamePrefixListeners.forEach(listener => listener(inMemoryDb.filenamePrefix || ''));
    localAllowMonthSwitchListeners.forEach(listener => listener(inMemoryDb.allowMonthSwitch || false));
    localStaffingDemandListeners.forEach(listener => listener({
      operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
      operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
      openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
      closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
      peakStartTime: inMemoryDb.peakStartTime || '11:30',
      peakEndTime: inMemoryDb.peakEndTime || '13:30',
      weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
      weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
    }));
    localMonthlyRevenuesListeners.forEach(listener => {
      const revenues: Record<number, number> = {};
      if (inMemoryDb.monthlyRevenues) {
        Object.entries(inMemoryDb.monthlyRevenues).forEach(([k, v]) => {
          revenues[Number(k)] = Number(v);
        });
      }
      listener(revenues);
    });
    localRevenueStaffRulesListeners.forEach(listener => listener(inMemoryDb.revenueStaffRules || {
      tier1Limit: 1500,
      tier2Limit: 2500,
      tier3Limit: 3500,
      tier1Staff: 2,
      tier2Staff: 3,
      tier3Staff: 4,
      tier4Staff: 5,
      incrementAmount: 1000,
      maxStaff: 8
    }));
  }
};

const saveDbForDate = async (dateStr?: string) => {
  const monthStr = dateStr ? dateStr.substring(0, 7) : new Date().toISOString().substring(0, 7);

  // Ensure target month's data is loaded (first time only — callers sync before mutating for multi-tab safety)
  if (!loadedMonths.has(monthStr)) {
    await syncActiveMonth(monthStr);
  }

  // Sync to localStorage backup
  localStorage.setItem('weekly_work_schedules', JSON.stringify(inMemoryDb.schedules));
  localStorage.setItem('weekly_worker_availabilities', JSON.stringify(inMemoryDb.availabilities));
  localStorage.setItem('hourly_staffing_targets', JSON.stringify(inMemoryDb.staffingTargets));
  localStorage.setItem('employees_list', JSON.stringify(inMemoryDb.employees));
  localStorage.setItem('scheduler_deadline_day', (inMemoryDb.deadlineDay || 20).toString());
  localStorage.setItem('scheduler_start_day', (inMemoryDb.startDay || 15).toString());
  localStorage.setItem('scheduler_operating_start_time', inMemoryDb.operatingStartTime || '06:30');
  localStorage.setItem('scheduler_operating_end_time', inMemoryDb.operatingEndTime || '20:00');
  localStorage.setItem('scheduler_shift_morning_start', inMemoryDb.shiftMorningStart || '06:30');
  localStorage.setItem('scheduler_shift_morning_end', inMemoryDb.shiftMorningEnd || '15:30');
  localStorage.setItem('scheduler_shift_evening_start', inMemoryDb.shiftEveningStart || '08:30');
  localStorage.setItem('scheduler_shift_evening_end', inMemoryDb.shiftEveningEnd || '17:30');
  localStorage.setItem('scheduler_shift_presets', JSON.stringify(inMemoryDb.shiftPresets || []));
  localStorage.setItem('scheduler_employee_order', JSON.stringify(inMemoryDb.employeeOrder || []));
  localStorage.setItem('monthly_revenue_data', JSON.stringify(inMemoryDb.monthlyRevenues || {}));
  localStorage.setItem('revenue_staff_rules', JSON.stringify(inMemoryDb.revenueStaffRules || {}));
  localStorage.setItem('marked_empty_cells', JSON.stringify(inMemoryDb.markedEmptyCells || {}));
  localStorage.setItem('scheduler_filename_prefix', inMemoryDb.filenamePrefix || '');
  localStorage.setItem('scheduler_staffing_demand_config', JSON.stringify({
    operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
    operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
    openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
    closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
    peakStartTime: inMemoryDb.peakStartTime || '11:30',
    peakEndTime: inMemoryDb.peakEndTime || '13:30',
    weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
    weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
  }));

  // Trigger active listeners immediately for immediate UI response
  localListeners.forEach(listener => listener([...inMemoryDb.schedules]));
  localAvailabilityListeners.forEach(listener => listener([...inMemoryDb.availabilities]));
  localStaffingTargetListeners.forEach(listener => listener([...inMemoryDb.staffingTargets]));
  localEmployeeListeners.forEach(listener => listener([...inMemoryDb.employees]));
  localDeadlineDayListeners.forEach(listener => listener(inMemoryDb.deadlineDay || 20));
  localStartDayListeners.forEach(listener => listener(inMemoryDb.startDay || 15));
  localOperatingStartTimeListeners.forEach(listener => listener(inMemoryDb.operatingStartTime || '06:30'));
  localOperatingEndTimeListeners.forEach(listener => listener(inMemoryDb.operatingEndTime || '20:00'));
  localShiftMorningStartListeners.forEach(listener => listener(inMemoryDb.shiftMorningStart || '06:30'));
  localShiftMorningEndListeners.forEach(listener => listener(inMemoryDb.shiftMorningEnd || '15:30'));
  localShiftEveningStartListeners.forEach(listener => listener(inMemoryDb.shiftEveningStart || '08:30'));
  localShiftEveningEndListeners.forEach(listener => listener(inMemoryDb.shiftEveningEnd || '17:30'));
  localShiftPresetsListeners.forEach(listener => listener(inMemoryDb.shiftPresets || []));
  localEmployeeOrderListeners.forEach(listener => listener(inMemoryDb.employeeOrder || []));
  localFilenamePrefixListeners.forEach(listener => listener(inMemoryDb.filenamePrefix || ''));
  localAllowMonthSwitchListeners.forEach(listener => listener(inMemoryDb.allowMonthSwitch || false));
  localStaffingDemandListeners.forEach(listener => listener({
    operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
    operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
    openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
    closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
    peakStartTime: inMemoryDb.peakStartTime || '11:30',
    peakEndTime: inMemoryDb.peakEndTime || '13:30',
    weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
    weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
  }));
  localMonthlyRevenuesListeners.forEach(listener => {
    const revenues: Record<number, number> = {};
    if (inMemoryDb.monthlyRevenues) {
      Object.entries(inMemoryDb.monthlyRevenues).forEach(([k, v]) => {
        revenues[Number(k)] = Number(v);
      });
    }
    listener(revenues);
  });
  localRevenueStaffRulesListeners.forEach(listener => listener(inMemoryDb.revenueStaffRules || {
    tier1Limit: 1500,
    tier2Limit: 2500,
    tier3Limit: 3500,
    tier1Staff: 2,
    tier2Staff: 3,
    tier3Staff: 4,
    tier4Staff: 5,
    incrementAmount: 1000,
    maxStaff: 8
  }));
  localMarkedEmptyCellsListeners.forEach(listener => listener(inMemoryDb.markedEmptyCells || {}));

  // POST current in-memory state to local JSON file
  try {
    const monthSchedules = inMemoryDb.schedules.filter(s => s.date.substring(0, 7) === monthStr);
    const monthAvailabilities = inMemoryDb.availabilities.filter(a => a.date.substring(0, 7) === monthStr);
    const monthTargets = inMemoryDb.staffingTargets.filter(t => !t.date || t.date.substring(0, 7) === monthStr);

    const payload = {
      schedules: monthSchedules,
      availabilities: monthAvailabilities,
      staffingTargets: monthTargets,
      employees: inMemoryDb.employees,
      deadlineDay: inMemoryDb.deadlineDay || 20,
      startDay: inMemoryDb.startDay || 15,
      allowMonthSwitch: inMemoryDb.allowMonthSwitch || false,
      operatingStartTime: inMemoryDb.operatingStartTime || '06:30',
      operatingEndTime: inMemoryDb.operatingEndTime || '18:00',
      operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
      operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
      openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 2,
      closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 2,
      peakStartTime: inMemoryDb.peakStartTime || '11:30',
      peakEndTime: inMemoryDb.peakEndTime || '13:30',
      weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 3,
      weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 4,
      shiftMorningStart: inMemoryDb.shiftMorningStart || '06:30',
      shiftMorningEnd: inMemoryDb.shiftMorningEnd || '15:30',
      shiftEveningStart: inMemoryDb.shiftEveningStart || '08:30',
      shiftEveningEnd: inMemoryDb.shiftEveningEnd || '17:30',
      shiftPresets: inMemoryDb.shiftPresets || [],
      employeeOrder: inMemoryDb.employeeOrder || [],
      monthlyRevenues: inMemoryDb.monthlyRevenues || {},
      filenamePrefix: inMemoryDb.filenamePrefix || '',
      revenueStaffRules: inMemoryDb.revenueStaffRules || {
        tier1Limit: 1500,
        tier2Limit: 2500,
        tier3Limit: 3500,
        tier1Staff: 2,
        tier2Staff: 3,
        tier3Staff: 4,
        tier4Staff: 5,
        incrementAmount: 1000,
        maxStaff: 8
      }
    };

    await fetch(`/api/db?month=${monthStr}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    console.error(`Failed to write to local file DB for ${monthStr}:`, e);
  }
};

// Initial data load when import happens
loadFileDb();

export const subscribeToSchedules = (callback: (schedules: WorkSchedule[]) => void) => {
  if (isValidConfig && db) {
    const schedulesCollection = collection(db, 'schedules');
    const q = query(schedulesCollection, orderBy('createdAt', 'desc'));

    return onSnapshot(q, (snapshot) => {
      const schedules = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as WorkSchedule[];
      callback(schedules);
    });
  } else {
    localListeners.push(callback);
    callback([...inMemoryDb.schedules]);
    return () => {
      localListeners = localListeners.filter(l => l !== callback);
    };
  }
};

const stripUndefined = <T extends Record<string, any>>(obj: T): T => {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => value !== undefined)
  ) as T;
};

export const addSchedule = async (schedule: Omit<WorkSchedule, 'id' | 'createdAt'>) => {
  const newSchedule = stripUndefined({
    ...schedule,
    createdAt: Date.now()
  });

  if (isValidConfig && db) {
    const schedulesCollection = collection(db, 'schedules');
    return await addDoc(schedulesCollection, newSchedule);
  } else {
    const createdItem: WorkSchedule = {
      id: Math.random().toString(36).substring(2, 9),
      ...newSchedule
    };
    inMemoryDb.schedules = [createdItem, ...inMemoryDb.schedules];
    await saveDbForDate(schedule.date);
    return createdItem;
  }
};

export const updateSchedule = async (id: string, updates: Partial<Omit<WorkSchedule, 'id' | 'createdAt'>>) => {
  const cleanUpdates = stripUndefined(updates);
  if (isValidConfig && db) {
    const docRef = doc(db, 'schedules', id);
    return await updateDoc(docRef, cleanUpdates);
  } else {
    let affectedDate = '';
    inMemoryDb.schedules = inMemoryDb.schedules.map(item => {
      if (item.id === id) {
        affectedDate = cleanUpdates.date || item.date;
        return { ...item, ...cleanUpdates };
      }
      return item;
    });
    await saveDbForDate(affectedDate);
  }
};

export const deleteSchedule = async (id: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'schedules', id);
    return await deleteDoc(docRef);
  } else {
    const itemToDelete = inMemoryDb.schedules.find(item => item.id === id);
    // Sync before deleting so we don't lose other tabs' recent writes
    if (itemToDelete) await syncActiveMonth(itemToDelete.date.substring(0, 7));
    inMemoryDb.schedules = inMemoryDb.schedules.filter(item => item.id !== id);
    await saveDbForDate(itemToDelete?.date);
  }
};

export type ScheduleClearSource = 'ai' | 'rule' | 'instant' | 'manual';

export const clearConfirmedSchedulesInRange = async (
  startDateStr: string,
  endDateStr: string,
  targetSourcesInput: ScheduleClearSource[] | boolean = false
): Promise<{ deletedSchedulesCount: number; resetAvailabilitiesCount: number }> => {
  if (!startDateStr || !endDateStr) return { deletedSchedulesCount: 0, resetAvailabilitiesCount: 0 };

  // Resolve target sources from input
  let targetSources: ScheduleClearSource[];
  if (typeof targetSourcesInput === 'boolean') {
    // Backwards compatibility: true means only automated (ai + rule), false means all
    targetSources = targetSourcesInput ? ['ai', 'rule'] : ['ai', 'rule', 'instant', 'manual'];
  } else if (Array.isArray(targetSourcesInput) && targetSourcesInput.length > 0) {
    targetSources = targetSourcesInput;
  } else {
    targetSources = ['ai', 'rule', 'instant', 'manual'];
  }

  const targetSourceSet = new Set<ScheduleClearSource>(targetSources);

  const getScheduleSource = (s: WorkSchedule): ScheduleClearSource => {
    if (s.scheduleSource && ['ai', 'rule', 'instant', 'manual'].includes(s.scheduleSource)) {
      return s.scheduleSource as ScheduleClearSource;
    }
    const notesLower = ((s.notes || '') + ' ' + (s.managerNotes || '')).toLowerCase();
    if (notesLower.includes('🤖') || notesLower.includes('ai') || notesLower.includes('ai生成')) {
      return 'ai';
    }
    if (notesLower.includes('規則') || notesLower.includes('自動排班') || notesLower.includes('演算法')) {
      return 'rule';
    }
    if (s.availabilityId) {
      return 'instant';
    }
    return 'manual';
  };

  if (isValidConfig && db) {
    const schedulesCollection = collection(db, 'schedules');
    const qSchedules = query(schedulesCollection, where('date', '>=', startDateStr), where('date', '<=', endDateStr));
    const schedSnap = await getDocs(qSchedules);

    const docsToDelete = schedSnap.docs.filter(docSnap => {
      const data = docSnap.data() as WorkSchedule;
      const src = getScheduleSource(data);
      return targetSourceSet.has(src);
    });

    const deletePromises = docsToDelete.map(docSnap => deleteDoc(doc(db, 'schedules', docSnap.id)));
    await Promise.all(deletePromises);

    const deletedAvailabilityIds = new Set(docsToDelete.map(d => (d.data() as WorkSchedule).availabilityId).filter(Boolean));

    const availsCollection = collection(db, 'availabilities');
    const qAvails = query(availsCollection, where('date', '>=', startDateStr), where('date', '<=', endDateStr));
    const availSnap = await getDocs(qAvails);

    const availsToReset = availSnap.docs.filter(docSnap => {
      return deletedAvailabilityIds.has(docSnap.id);
    });

    const resetPromises = availsToReset.map(docSnap => updateDoc(doc(db, 'availabilities', docSnap.id), { confirmed: false }));
    await Promise.all(resetPromises);

    return { deletedSchedulesCount: docsToDelete.length, resetAvailabilitiesCount: availsToReset.length };
  } else {
    const startMonth = startDateStr.substring(0, 7);
    await syncActiveMonth(startMonth);

    const schedulesInRange = inMemoryDb.schedules.filter(
      s => s.date >= startDateStr && s.date <= endDateStr
    );

    const schedulesToDelete = schedulesInRange.filter(s => {
      const src = getScheduleSource(s);
      return targetSourceSet.has(src);
    });

    const deletedIds = new Set(schedulesToDelete.map(s => s.id));
    const deletedAvailIds = new Set(schedulesToDelete.map(s => s.availabilityId).filter(Boolean));

    inMemoryDb.schedules = inMemoryDb.schedules.filter(s => !deletedIds.has(s.id));

    let resetCount = 0;
    inMemoryDb.availabilities = inMemoryDb.availabilities.map(a => {
      if (a.date >= startDateStr && a.date <= endDateStr) {
        if (deletedAvailIds.has(a.id)) {
          resetCount++;
          return { ...a, confirmed: false };
        }
      }
      return a;
    });

    await saveDbForDate(startDateStr);
    return { deletedSchedulesCount: schedulesToDelete.length, resetAvailabilitiesCount: resetCount };
  }
};

export const subscribeToAvailabilities = (callback: (availabilities: WorkerAvailability[]) => void) => {
  if (isValidConfig && db) {
    const availabilitiesCollection = collection(db, 'availabilities');
    const q = query(availabilitiesCollection, orderBy('createdAt', 'desc'));

    return onSnapshot(q, (snapshot) => {
      const availabilities = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as WorkerAvailability[];
      callback(availabilities);
    });
  } else {
    localAvailabilityListeners.push(callback);
    callback([...inMemoryDb.availabilities]);
    return () => {
      localAvailabilityListeners = localAvailabilityListeners.filter(l => l !== callback);
    };
  }
};

export const addAvailability = async (availability: Omit<WorkerAvailability, 'id' | 'createdAt'>) => {
  const newAvail = stripUndefined({
    ...availability,
    createdAt: Date.now()
  });

  if (isValidConfig && db) {
    const availabilitiesCollection = collection(db, 'availabilities');
    return await addDoc(availabilitiesCollection, newAvail);
  } else {
    // Sync fresh server state BEFORE adding to prevent stale in-memory from overwriting
    // changes made by another tab (e.g. manager confirming a schedule while worker adds more).
    const monthStr = availability.date.substring(0, 7);
    await syncActiveMonth(monthStr);

    const createdItem: WorkerAvailability = {
      id: Math.random().toString(36).substring(2, 9),
      ...newAvail
    };
    inMemoryDb.availabilities = [createdItem, ...inMemoryDb.availabilities];
    await saveDbForDate(availability.date);
    return createdItem;
  }
};

export const deleteAvailability = async (id: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'availabilities', id);
    return await deleteDoc(docRef);
  } else {
    const itemToDelete = inMemoryDb.availabilities.find(item => item.id === id);
    // Sync before deleting so we don't lose other tabs' recent writes
    if (itemToDelete) {
      await syncActiveMonth(itemToDelete.date.substring(0, 7));
    }
    inMemoryDb.availabilities = inMemoryDb.availabilities.filter(item => item.id !== id);
    await saveDbForDate(itemToDelete?.date);
  }
};

export const updateAvailability = async (id: string, updates: Partial<Omit<WorkerAvailability, 'id' | 'createdAt'>>) => {
  const cleanUpdates = stripUndefined(updates);
  if (isValidConfig && db) {
    const docRef = doc(db, 'availabilities', id);
    return await updateDoc(docRef, cleanUpdates);
  } else {
    let affectedDate = '';
    inMemoryDb.availabilities = inMemoryDb.availabilities.map(item => {
      if (item.id === id) {
        affectedDate = cleanUpdates.date || item.date;
        return { ...item, ...cleanUpdates };
      }
      return item;
    });
    await saveDbForDate(affectedDate);
  }
};


export const subscribeToStaffingTargets = (callback: (targets: StaffingTarget[]) => void) => {
  if (isValidConfig && db) {
    const targetsCollection = collection(db, 'staffing_targets');
    return onSnapshot(targetsCollection, (snapshot) => {
      const targets = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as StaffingTarget[];
      callback(targets);
    });
  } else {
    localStaffingTargetListeners.push(callback);
    callback([...inMemoryDb.staffingTargets]);
    return () => {
      localStaffingTargetListeners = localStaffingTargetListeners.filter(l => l !== callback);
    };
  }
};

export const updateStaffingTarget = async (hour: number, targetCount: number, date?: string) => {
  const targetId = date ? `date-${date}-hour-${hour}` : `hour-${hour}`;
  const payload = { hour, targetCount, ...(date ? { date } : {}) };

  if (isValidConfig && db) {
    const docRef = doc(db, 'staffing_targets', targetId);
    return await setDoc(docRef, payload, { merge: true });
  } else {
    if (date) {
      const monthStr = date.substring(0, 7);
      await syncActiveMonth(monthStr);
    }
    const existingIndex = inMemoryDb.staffingTargets.findIndex(t => t.hour === hour && (date ? t.date === date : !t.date));
    if (existingIndex > -1) {
      inMemoryDb.staffingTargets[existingIndex].targetCount = targetCount;
    } else {
      inMemoryDb.staffingTargets.push({ id: targetId, hour, targetCount, date });
    }
    await saveDbForDate(date);
  }
};

export const subscribeToEmployees = (callback: (employees: Employee[]) => void) => {
  if (isValidConfig && db) {
    const employeesCollection = collection(db, 'employees');
    const q = query(employeesCollection, orderBy('createdAt', 'desc'));

    return onSnapshot(q, (snapshot) => {
      const employees = snapshot.docs.map(doc => migrateEmployee({
        id: doc.id,
        ...doc.data()
      }));
      callback(employees);
    });
  } else {
    localEmployeeListeners.push(callback);
    callback([...inMemoryDb.employees]);
    return () => {
      localEmployeeListeners = localEmployeeListeners.filter(l => l !== callback);
    };
  }
};

export const addEmployee = async (employee: Omit<Employee, 'id' | 'createdAt'>) => {
  const newEmp = stripUndefined({
    ...employee,
    createdAt: Date.now()
  });

  if (isValidConfig && db) {
    const employeesCollection = collection(db, 'employees');
    return await addDoc(employeesCollection, newEmp);
  } else {
    const generatedId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `emp-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    const createdItem: Employee = {
      id: generatedId,
      ...newEmp
    };
    inMemoryDb.employees = [createdItem, ...inMemoryDb.employees];
    await saveDbForDate();
    return createdItem;
  }
};

export const updateEmployee = async (id: string, updates: Partial<Omit<Employee, 'id' | 'createdAt'>>) => {
  const cleanUpdates = stripUndefined(updates);
  if (isValidConfig && db) {
    const docRef = doc(db, 'employees', id);
    return await updateDoc(docRef, cleanUpdates);
  } else {
    inMemoryDb.employees = inMemoryDb.employees.map(item => {
      if (item.id === id) {
        return { ...item, ...cleanUpdates };
      }
      return item;
    });
    await saveDbForDate();
  }
};

export interface RenameEmployeeResult {
  schedulesUpdated: number;
  availabilitiesUpdated: number;
  punchEventsUpdated: number;
  orderUpdated: boolean;
  markedCellsUpdated: boolean;
}

/**
 * Cascades an employee rename (or merges an orphaned old name into an active employee)
 * across schedules, availabilities, punch_events, employeeOrder, and markedEmptyCells.
 */
export const renameEmployeeReferences = async (
  oldName: string,
  newName: string,
  targetEmployeeId?: string
): Promise<RenameEmployeeResult> => {
  const oldKey = normalizeEmployeeName(oldName);
  const trimmedNew = newName.trim();
  const emptyResult: RenameEmployeeResult = {
    schedulesUpdated: 0,
    availabilitiesUpdated: 0,
    punchEventsUpdated: 0,
    orderUpdated: false,
    markedCellsUpdated: false
  };

  if (!oldKey || !trimmedNew || oldName.trim() === trimmedNew) {
    return emptyResult;
  }

  let schedulesUpdated = 0;
  let availabilitiesUpdated = 0;
  let punchEventsUpdated = 0;
  let orderUpdated = false;
  let markedCellsUpdated = false;

  const matchesOldOrId = (rec: { employeeId?: string | null; employeeName?: string }) => {
    if (targetEmployeeId && rec.employeeId === targetEmployeeId) {
      return rec.employeeName?.trim() !== trimmedNew;
    }
    return normalizeEmployeeName(rec.employeeName) === oldKey;
  };

  if (isValidConfig && db) {
    const firestoreDb = db;
    const pendingOps: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];

    const schedSnap = await getDocs(collection(firestoreDb, 'schedules'));
    schedSnap.forEach((docSnap) => {
      const data = docSnap.data() as Partial<WorkSchedule>;
      if (matchesOldOrId(data)) {
        const updatePayload: Record<string, unknown> = { employeeName: trimmedNew };
        if (targetEmployeeId) updatePayload.employeeId = targetEmployeeId;
        if (!data.title || normalizeEmployeeName(data.title) === oldKey) {
          updatePayload.title = trimmedNew;
        }
        pendingOps.push((batch) => batch.update(doc(firestoreDb, 'schedules', docSnap.id), updatePayload));
        schedulesUpdated++;
      }
    });

    const availSnap = await getDocs(collection(firestoreDb, 'availabilities'));
    availSnap.forEach((docSnap) => {
      const data = docSnap.data() as Partial<WorkerAvailability>;
      if (matchesOldOrId(data)) {
        const updatePayload: Record<string, unknown> = { employeeName: trimmedNew };
        if (targetEmployeeId) updatePayload.employeeId = targetEmployeeId;
        pendingOps.push((batch) =>
          batch.update(doc(firestoreDb, 'availabilities', docSnap.id), updatePayload)
        );
        availabilitiesUpdated++;
      }
    });

    try {
      const punchSnap = await getDocs(collection(firestoreDb, 'punch_events'));
      punchSnap.forEach((docSnap) => {
        const data = docSnap.data() as Partial<PunchEvent>;
        if (matchesOldOrId(data)) {
          const updatePayload: Record<string, unknown> = { employeeName: trimmedNew };
          if (targetEmployeeId) updatePayload.employeeId = targetEmployeeId;
          pendingOps.push((batch) =>
            batch.update(doc(firestoreDb, 'punch_events', docSnap.id), updatePayload)
          );
          punchEventsUpdated++;
        }
      });
    } catch (err) {
      console.warn('Could not cascade rename to punch_events:', err);
    }

    // Commit in chunks of 450 (Firestore limit is 500 writes per batch)
    const BATCH_LIMIT = 450;
    for (let i = 0; i < pendingOps.length; i += BATCH_LIMIT) {
      const batch = writeBatch(firestoreDb);
      const chunk = pendingOps.slice(i, i + BATCH_LIMIT);
      chunk.forEach((op) => op(batch));
      await batch.commit();
    }

    // Update settings/global (employeeOrder & markedEmptyCells)
    const globalRef = doc(firestoreDb, 'settings', 'global');
    const globalSnap = await getDoc(globalRef);
    if (globalSnap.exists()) {
      const globalData = globalSnap.data();
      const globalUpdates: Record<string, unknown> = {};

      if (Array.isArray(globalData.employeeOrder)) {
        const nextOrder = remapEmployeeOrder(globalData.employeeOrder, oldName, trimmedNew);
        if (JSON.stringify(nextOrder) !== JSON.stringify(globalData.employeeOrder)) {
          globalUpdates.employeeOrder = nextOrder;
          orderUpdated = true;
        }
      }

      if (globalData.markedEmptyCells && typeof globalData.markedEmptyCells === 'object') {
        const { updated, changed } = remapMarkedEmptyCells(
          globalData.markedEmptyCells,
          oldName,
          trimmedNew
        );
        if (changed) {
          globalUpdates.markedEmptyCells = updated;
          markedCellsUpdated = true;
        }
      }

      if (Object.keys(globalUpdates).length > 0) {
        await setDoc(globalRef, globalUpdates, { merge: true });
      }
    }

    // Also update local punch cache if present
    const localPunches = getLocalPunchEvents();
    let localPunchChanged = false;
    const nextLocalPunches = localPunches.map((ev) => {
      if (matchesOldOrId(ev)) {
        localPunchChanged = true;
        return {
          ...ev,
          employeeName: trimmedNew,
          ...(targetEmployeeId ? { employeeId: targetEmployeeId } : {})
        };
      }
      return ev;
    });
    if (localPunchChanged) {
      saveLocalPunchEvents(nextLocalPunches);
    }
  } else {
    const affectedDates = new Set<string>();

    inMemoryDb.schedules = inMemoryDb.schedules.map((s) => {
      if (matchesOldOrId(s)) {
        schedulesUpdated++;
        if (s.date) affectedDates.add(s.date.substring(0, 7));
        return {
          ...s,
          ...(targetEmployeeId ? { employeeId: targetEmployeeId } : {}),
          employeeName: trimmedNew,
          title: !s.title || normalizeEmployeeName(s.title) === oldKey ? trimmedNew : s.title
        };
      }
      return s;
    });

    inMemoryDb.availabilities = inMemoryDb.availabilities.map((a) => {
      if (matchesOldOrId(a)) {
        availabilitiesUpdated++;
        if (a.date) affectedDates.add(a.date.substring(0, 7));
        return {
          ...a,
          ...(targetEmployeeId ? { employeeId: targetEmployeeId } : {}),
          employeeName: trimmedNew
        };
      }
      return a;
    });

    const nextOrder = remapEmployeeOrder(inMemoryDb.employeeOrder || [], oldName, trimmedNew);
    if (JSON.stringify(nextOrder) !== JSON.stringify(inMemoryDb.employeeOrder || [])) {
      inMemoryDb.employeeOrder = nextOrder;
      orderUpdated = true;
    }

    const { updated: nextMarked, changed: markedChanged } = remapMarkedEmptyCells(
      inMemoryDb.markedEmptyCells || {},
      oldName,
      trimmedNew
    );
    if (markedChanged) {
      inMemoryDb.markedEmptyCells = nextMarked;
      markedCellsUpdated = true;
    }

    const localPunches = getLocalPunchEvents();
    const nextLocalPunches = localPunches.map((ev) => {
      if (matchesOldOrId(ev)) {
        punchEventsUpdated++;
        return {
          ...ev,
          ...(targetEmployeeId ? { employeeId: targetEmployeeId } : {}),
          employeeName: trimmedNew
        };
      }
      return ev;
    });
    if (punchEventsUpdated > 0) {
      saveLocalPunchEvents(nextLocalPunches);
    }

    if (affectedDates.size > 0) {
      for (const monthStr of affectedDates) {
        await saveDbForDate(`${monthStr}-01`);
      }
    } else {
      await saveDbForDate();
    }
  }

  return {
    schedulesUpdated,
    availabilitiesUpdated,
    punchEventsUpdated,
    orderUpdated,
    markedCellsUpdated
  };
};

/**
 * Silently upgrades legacy schedules, availabilities, and punch events that lack `employeeId`
 * whenever their `employeeName` unambiguously matches an existing Employee record.
 * Never touches ambiguous or orphaned records.
 */
export const backfillEmployeeIdsQuietly = async (
  employees: Employee[],
  schedules: WorkSchedule[],
  availabilities: WorkerAvailability[]
): Promise<{ schedulesStamped: number; availabilitiesStamped: number; punchEventsStamped: number }> => {
  let schedulesStamped = 0;
  let availabilitiesStamped = 0;
  let punchEventsStamped = 0;

  if (isValidConfig && db) {
    const firestoreDb = db;
    const plan = buildEmployeeIdBackfillPlan(employees, schedules, availabilities, []);
    const pendingOps: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];

    for (const item of plan.schedulesToStamp) {
      pendingOps.push((batch) =>
        batch.update(doc(firestoreDb, 'schedules', item.id), { employeeId: item.employeeId })
      );
      schedulesStamped++;
    }

    for (const item of plan.availabilitiesToStamp) {
      pendingOps.push((batch) =>
        batch.update(doc(firestoreDb, 'availabilities', item.id), { employeeId: item.employeeId })
      );
      availabilitiesStamped++;
    }

    const BATCH_LIMIT = 450;
    for (let i = 0; i < pendingOps.length; i += BATCH_LIMIT) {
      const batch = writeBatch(firestoreDb);
      pendingOps.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
      await batch.commit();
    }

    // Backfill live Firestore punch_events in a separate isolated pass so stale localStorage entries never affect schedule batches
    try {
      const punchSnap = await getDocs(collection(firestoreDb, 'punch_events'));
      const livePunches: PunchEvent[] = punchSnap.docs.map(docSnap => {
        const data = docSnap.data();
        return {
          id: docSnap.id,
          employeeId: data.employeeId ?? null,
          employeeName: data.employeeName || '',
          workplace: data.workplace || '',
          action: data.action as PunchAction,
          timestamp: data.timestamp || '',
          date: data.date || '',
          timeStr: data.timeStr || '',
          createdAt: data.createdAt || 0
        };
      });
      const punchPlan = buildEmployeeIdBackfillPlan(employees, [], [], livePunches);
      const punchOps: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      for (const item of punchPlan.punchEventsToStamp) {
        punchOps.push((batch) =>
          batch.update(doc(firestoreDb, 'punch_events', item.id), { employeeId: item.employeeId })
        );
        punchEventsStamped++;
      }
      for (let i = 0; i < punchOps.length; i += BATCH_LIMIT) {
        const batch = writeBatch(firestoreDb);
        punchOps.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
        await batch.commit();
      }
    } catch (err) {
      console.warn('Quiet punch_events employeeId backfill skipped:', err);
    }
  } else {
    const localPunches = getLocalPunchEvents();
    const plan = buildEmployeeIdBackfillPlan(employees, schedules, availabilities, localPunches);
    if (
      plan.schedulesToStamp.length === 0 &&
      plan.availabilitiesToStamp.length === 0 &&
      plan.punchEventsToStamp.length === 0
    ) {
      return { schedulesStamped, availabilitiesStamped, punchEventsStamped };
    }

    const affectedMonths = new Set<string>();
    const schedIdMap = new Map(plan.schedulesToStamp.map(s => [s.id, s.employeeId]));
    const availIdMap = new Map(plan.availabilitiesToStamp.map(a => [a.id, a.employeeId]));
    const punchIdMap = new Map(plan.punchEventsToStamp.map(p => [p.id, p.employeeId]));

    if (schedIdMap.size > 0) {
      inMemoryDb.schedules = inMemoryDb.schedules.map(s => {
        const empId = schedIdMap.get(s.id);
        if (!empId) return s;
        schedulesStamped++;
        if (s.date) affectedMonths.add(s.date.substring(0, 7));
        return { ...s, employeeId: empId };
      });
    }

    if (availIdMap.size > 0) {
      inMemoryDb.availabilities = inMemoryDb.availabilities.map(a => {
        const empId = availIdMap.get(a.id);
        if (!empId) return a;
        availabilitiesStamped++;
        if (a.date) affectedMonths.add(a.date.substring(0, 7));
        return { ...a, employeeId: empId };
      });
    }

    if (punchIdMap.size > 0) {
      saveLocalPunchEvents(
        localPunches.map(ev => {
          const empId = punchIdMap.get(ev.id);
          if (!empId) return ev;
          punchEventsStamped++;
          return { ...ev, employeeId: empId };
        })
      );
    }

    for (const monthStr of affectedMonths) {
      await saveDbForDate(`${monthStr}-01`);
    }
  }

  return { schedulesStamped, availabilitiesStamped, punchEventsStamped };
};

export const deleteEmployee = async (id: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'employees', id);
    return await deleteDoc(docRef);
  } else {
    inMemoryDb.employees = inMemoryDb.employees.filter(item => item.id !== id);
    await saveDbForDate();
  }
};

export const updateDayNote = async (date: string, note: string) => {
  const targetId = `date-${date}-note`;
  const payload = { hour: 99, targetCount: 0, date, note };

  if (isValidConfig && db) {
    const docRef = doc(db, 'staffing_targets', targetId);
    return await setDoc(docRef, payload, { merge: true });
  } else {
    const monthStr = date.substring(0, 7);
    await syncActiveMonth(monthStr);

    const existingIndex = inMemoryDb.staffingTargets.findIndex(t => t.hour === 99 && t.date === date);
    if (existingIndex > -1) {
      inMemoryDb.staffingTargets[existingIndex].note = note;
    } else {
      inMemoryDb.staffingTargets.push({ id: targetId, hour: 99, targetCount: 0, date, note });
    }
    await saveDbForDate(date);
  }
};

export const subscribeToDeadlineDay = (callback: (day: number) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.deadlineDay !== undefined ? data.deadlineDay : 20);
      } else {
        callback(20);
      }
    });
  } else {
    localDeadlineDayListeners.push(callback);
    callback(inMemoryDb.deadlineDay || 20);
    return () => {
      localDeadlineDayListeners = localDeadlineDayListeners.filter(l => l !== callback);
    };
  }
};

export const updateDeadlineDay = async (day: number) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { deadlineDay: day }, { merge: true });
  } else {
    inMemoryDb.deadlineDay = day;
    await saveDbForDate();
  }
};

export const subscribeToStartDay = (callback: (day: number) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.startDay !== undefined ? data.startDay : 15);
      } else {
        callback(15);
      }
    });
  } else {
    localStartDayListeners.push(callback);
    callback(inMemoryDb.startDay || 15);
    return () => {
      localStartDayListeners = localStartDayListeners.filter(l => l !== callback);
    };
  }
};

export const updateStartDay = async (day: number) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { startDay: day }, { merge: true });
  } else {
    inMemoryDb.startDay = day;
    await saveDbForDate();
  }
};

export const subscribeToOperatingStartTime = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.operatingStartTime !== undefined ? data.operatingStartTime : '06:30');
      } else {
        callback('06:30');
      }
    });
  } else {
    localOperatingStartTimeListeners.push(callback);
    callback(inMemoryDb.operatingStartTime || '06:30');
    return () => {
      localOperatingStartTimeListeners = localOperatingStartTimeListeners.filter(l => l !== callback);
    };
  }
};

export const updateOperatingStartTime = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { operatingStartTime: time }, { merge: true });
  } else {
    inMemoryDb.operatingStartTime = time;
    await saveDbForDate();
  }
};

export const subscribeToOperatingEndTime = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.operatingEndTime !== undefined ? data.operatingEndTime : '20:00');
      } else {
        callback('20:00');
      }
    });
  } else {
    localOperatingEndTimeListeners.push(callback);
    callback(inMemoryDb.operatingEndTime || '20:00');
    return () => {
      localOperatingEndTimeListeners = localOperatingEndTimeListeners.filter(l => l !== callback);
    };
  }
};

export const updateOperatingEndTime = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { operatingEndTime: time }, { merge: true });
  } else {
    inMemoryDb.operatingEndTime = time;
    await saveDbForDate();
  }
};

export const subscribeToShiftMorningStart = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.shiftMorningStart !== undefined ? data.shiftMorningStart : '06:30');
      } else {
        callback('06:30');
      }
    });
  } else {
    localShiftMorningStartListeners.push(callback);
    callback(inMemoryDb.shiftMorningStart || '06:30');
    return () => {
      localShiftMorningStartListeners = localShiftMorningStartListeners.filter(l => l !== callback);
    };
  }
};

export const updateShiftMorningStart = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { shiftMorningStart: time }, { merge: true });
  } else {
    inMemoryDb.shiftMorningStart = time;
    await saveDbForDate();
  }
};

export const subscribeToShiftMorningEnd = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.shiftMorningEnd !== undefined ? data.shiftMorningEnd : '15:30');
      } else {
        callback('15:30');
      }
    });
  } else {
    localShiftMorningEndListeners.push(callback);
    callback(inMemoryDb.shiftMorningEnd || '15:30');
    return () => {
      localShiftMorningEndListeners = localShiftMorningEndListeners.filter(l => l !== callback);
    };
  }
};

export const updateShiftMorningEnd = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { shiftMorningEnd: time }, { merge: true });
  } else {
    inMemoryDb.shiftMorningEnd = time;
    await saveDbForDate();
  }
};

export const subscribeToShiftEveningStart = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.shiftEveningStart !== undefined ? data.shiftEveningStart : '08:30');
      } else {
        callback('08:30');
      }
    });
  } else {
    localShiftEveningStartListeners.push(callback);
    callback(inMemoryDb.shiftEveningStart || '08:30');
    return () => {
      localShiftEveningStartListeners = localShiftEveningStartListeners.filter(l => l !== callback);
    };
  }
};

export const updateShiftEveningStart = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { shiftEveningStart: time }, { merge: true });
  } else {
    inMemoryDb.shiftEveningStart = time;
    await saveDbForDate();
  }
};

export const subscribeToShiftEveningEnd = (callback: (time: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.shiftEveningEnd !== undefined ? data.shiftEveningEnd : '17:30');
      } else {
        callback('17:30');
      }
    });
  } else {
    localShiftEveningEndListeners.push(callback);
    callback(inMemoryDb.shiftEveningEnd || '17:30');
    return () => {
      localShiftEveningEndListeners = localShiftEveningEndListeners.filter(l => l !== callback);
    };
  }
};

export const updateShiftEveningEnd = async (time: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { shiftEveningEnd: time }, { merge: true });
  } else {
    inMemoryDb.shiftEveningEnd = time;
    await saveDbForDate();
  }
};

export const subscribeToShiftPresets = (callback: (presets: ShiftPreset[]) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.shiftPresets !== undefined ? data.shiftPresets : [
          { name: '早班', startTime: '06:30', endTime: '15:30' },
          { name: '晚班', startTime: '08:30', endTime: '17:30' }
        ]);
      } else {
        callback([
          { name: '早班', startTime: '06:30', endTime: '15:30' },
          { name: '晚班', startTime: '08:30', endTime: '17:30' }
        ]);
      }
    });
  } else {
    localShiftPresetsListeners.push(callback);
    callback(inMemoryDb.shiftPresets || [
      { name: '早班', startTime: '06:30', endTime: '15:30' },
      { name: '晚班', startTime: '08:30', endTime: '17:30' }
    ]);
    return () => {
      localShiftPresetsListeners = localShiftPresetsListeners.filter(l => l !== callback);
    };
  }
};

export const updateShiftPresets = async (presets: ShiftPreset[]) => {
  const firstPreset = presets[0];
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    const payload: any = { shiftPresets: presets };
    if (firstPreset) {
      payload.shiftMorningStart = firstPreset.startTime;
      payload.shiftMorningEnd = firstPreset.endTime;
    }
    return await setDoc(docRef, payload, { merge: true });
  } else {
    inMemoryDb.shiftPresets = presets;
    if (firstPreset) {
      inMemoryDb.shiftMorningStart = firstPreset.startTime;
      inMemoryDb.shiftMorningEnd = firstPreset.endTime;
    }
    await saveDbForDate();
  }
};

export const subscribeToPtAvailMode = (callback: (mode: PtAvailMode) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.ptAvailMode !== undefined && (data.ptAvailMode === 'static' || data.ptAvailMode === 'flex') ? data.ptAvailMode : 'static');
      } else {
        callback('static');
      }
    });
  } else {
    localPtAvailModeListeners.push(callback);
    callback(inMemoryDb.ptAvailMode || 'static');
    return () => {
      localPtAvailModeListeners = localPtAvailModeListeners.filter(l => l !== callback);
    };
  }
};

export const updatePtAvailMode = async (mode: PtAvailMode) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { ptAvailMode: mode }, { merge: true });
  } else {
    inMemoryDb.ptAvailMode = mode;
    localStorage.setItem('scheduler_pt_avail_mode', mode);
    localPtAvailModeListeners.forEach(listener => listener(mode));
    await saveDbForDate();
  }
};

export const subscribeToEmployeeOrder = (callback: (order: string[]) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.employeeOrder !== undefined ? data.employeeOrder : []);
      } else {
        callback([]);
      }
    });
  } else {
    localEmployeeOrderListeners.push(callback);
    callback(inMemoryDb.employeeOrder || []);
    return () => {
      localEmployeeOrderListeners = localEmployeeOrderListeners.filter(l => l !== callback);
    };
  }
};

export const updateEmployeeOrder = async (order: string[]) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { employeeOrder: order }, { merge: true });
  } else {
    inMemoryDb.employeeOrder = order;
    await saveDbForDate();
  }
};

export const subscribeToMonthlyRevenues = (callback: (revenues: Record<number, number>) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        const revenues: Record<number, number> = {};
        if (data.monthlyRevenues) {
          Object.entries(data.monthlyRevenues).forEach(([k, v]) => {
            revenues[Number(k)] = Number(v);
          });
        }
        callback(revenues);
      } else {
        callback({});
      }
    });
  } else {
    localMonthlyRevenuesListeners.push(callback);
    const revenues: Record<number, number> = {};
    if (inMemoryDb.monthlyRevenues) {
      Object.entries(inMemoryDb.monthlyRevenues).forEach(([k, v]) => {
        revenues[Number(k)] = Number(v);
      });
    }
    callback(revenues);
    return () => {
      localMonthlyRevenuesListeners = localMonthlyRevenuesListeners.filter(l => l !== callback);
    };
  }
};

export const updateMonthlyRevenues = async (revenues: Record<number, number>) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    const fsRevenues: Record<string, number> = {};
    Object.entries(revenues).forEach(([k, v]) => {
      fsRevenues[k] = v;
    });
    return await setDoc(docRef, { monthlyRevenues: fsRevenues }, { merge: true });
  } else {
    const jsonRevenues: Record<string, number> = {};
    Object.entries(revenues).forEach(([k, v]) => {
      jsonRevenues[k] = v;
    });
    inMemoryDb.monthlyRevenues = jsonRevenues;
    await saveDbForDate();
  }
};

export const subscribeToRevenueStaffRules = (callback: (rules: RevenueStaffRules) => void) => {
  const defaultRules: RevenueStaffRules = {
    tier1Limit: 1500,
    tier2Limit: 2500,
    tier3Limit: 3500,
    tier1Staff: 2,
    tier2Staff: 3,
    tier3Staff: 4,
    tier4Staff: 5,
    incrementAmount: 1000,
    maxStaff: 8
  };

  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.revenueStaffRules !== undefined ? data.revenueStaffRules : defaultRules);
      } else {
        callback(defaultRules);
      }
    });
  } else {
    localRevenueStaffRulesListeners.push(callback);
    callback(inMemoryDb.revenueStaffRules || defaultRules);
    return () => {
      localRevenueStaffRulesListeners = localRevenueStaffRulesListeners.filter(l => l !== callback);
    };
  }
};

export const updateRevenueStaffRules = async (rules: RevenueStaffRules) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { revenueStaffRules: rules }, { merge: true });
  } else {
    inMemoryDb.revenueStaffRules = rules;
    await saveDbForDate();
  }
};

export const subscribeToMarkedEmptyCells = (callback: (markedCells: Record<string, boolean>) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.markedEmptyCells !== undefined ? data.markedEmptyCells : {});
      } else {
        callback({});
      }
    });
  } else {
    localMarkedEmptyCellsListeners.push(callback);
    callback(inMemoryDb.markedEmptyCells || {});
    return () => {
      localMarkedEmptyCellsListeners = localMarkedEmptyCellsListeners.filter(l => l !== callback);
    };
  }
};

export const updateMarkedEmptyCells = async (markedCells: Record<string, boolean>) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { markedEmptyCells: markedCells }, { merge: true });
  } else {
    inMemoryDb.markedEmptyCells = markedCells;
    await saveDbForDate();
  }
};

export const subscribeToErpDays = (callback: (days: number[]) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.erpDays !== undefined ? data.erpDays : [1, 3, 5]);
      } else {
        callback([1, 3, 5]);
      }
    });
  } else {
    localErpDaysListeners.push(callback);
    callback(inMemoryDb.erpDays || [1, 3, 5]);
    return () => {
      localErpDaysListeners = localErpDaysListeners.filter(l => l !== callback);
    };
  }
};

export const updateErpDays = async (days: number[]) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { erpDays: days }, { merge: true });
  } else {
    inMemoryDb.erpDays = days;
    await saveDbForDate();
  }
};

export const subscribeToFilenamePrefix = (callback: (prefix: string) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.filenamePrefix !== undefined ? data.filenamePrefix : '');
      } else {
        callback('');
      }
    });
  } else {
    localFilenamePrefixListeners.push(callback);
    callback(inMemoryDb.filenamePrefix || '');
    return () => {
      localFilenamePrefixListeners = localFilenamePrefixListeners.filter(l => l !== callback);
    };
  }
};

export const updateFilenamePrefix = async (prefix: string) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { filenamePrefix: prefix }, { merge: true });
  } else {
    inMemoryDb.filenamePrefix = prefix;
    await saveDbForDate();
  }
};

export const subscribeToAllowMonthSwitch = (callback: (allowed: boolean) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback(data.allowMonthSwitch !== undefined ? !!data.allowMonthSwitch : false);
      } else {
        callback(false);
      }
    });
  } else {
    localAllowMonthSwitchListeners.push(callback);
    callback(inMemoryDb.allowMonthSwitch || false);
    return () => {
      localAllowMonthSwitchListeners = localAllowMonthSwitchListeners.filter(l => l !== callback);
    };
  }
};

export const updateAllowMonthSwitch = async (allowed: boolean) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, { allowMonthSwitch: allowed }, { merge: true });
  } else {
    inMemoryDb.allowMonthSwitch = allowed;
    localAllowMonthSwitchListeners.forEach(l => l(allowed));
    await saveDbForDate();
  }
};

export const subscribeToStaffingDemandConfig = (callback: (config: StaffingDemandConfig) => void) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return onSnapshot(docRef, (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data();
        callback({
          operatingStartTimeWeekend: data.operatingStartTimeWeekend || '06:30',
          operatingEndTimeWeekend: data.operatingEndTimeWeekend || '18:30',
          openingStaffCount: data.openingStaffCount !== undefined ? data.openingStaffCount : 1,
          closingStaffCount: data.closingStaffCount !== undefined ? data.closingStaffCount : 1,
          peakStartTime: data.peakStartTime || '11:30',
          peakEndTime: data.peakEndTime || '13:30',
          weekdayMaxStaff: data.weekdayMaxStaff !== undefined ? data.weekdayMaxStaff : 2,
          weekendMaxStaff: data.weekendMaxStaff !== undefined ? data.weekendMaxStaff : 2,
        });
      } else {
        callback(DEFAULT_STAFFING_DEMAND_CONFIG);
      }
    });
  } else {
    localStaffingDemandListeners.push(callback);
    callback({
      operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
      operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
      openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 1,
      closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 1,
      peakStartTime: inMemoryDb.peakStartTime || '11:30',
      peakEndTime: inMemoryDb.peakEndTime || '13:30',
      weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 2,
      weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 2,
    });
    return () => {
      localStaffingDemandListeners = localStaffingDemandListeners.filter(l => l !== callback);
    };
  }
};

export const updateStaffingDemandConfig = async (config: Partial<StaffingDemandConfig>) => {
  if (isValidConfig && db) {
    const docRef = doc(db, 'settings', 'global');
    return await setDoc(docRef, config, { merge: true });
  } else {
    if (config.operatingStartTimeWeekend !== undefined) inMemoryDb.operatingStartTimeWeekend = config.operatingStartTimeWeekend;
    if (config.operatingEndTimeWeekend !== undefined) inMemoryDb.operatingEndTimeWeekend = config.operatingEndTimeWeekend;
    if (config.openingStaffCount !== undefined) inMemoryDb.openingStaffCount = config.openingStaffCount;
    if (config.closingStaffCount !== undefined) inMemoryDb.closingStaffCount = config.closingStaffCount;
    if (config.peakStartTime !== undefined) inMemoryDb.peakStartTime = config.peakStartTime;
    if (config.peakEndTime !== undefined) inMemoryDb.peakEndTime = config.peakEndTime;
    if (config.weekdayMaxStaff !== undefined) inMemoryDb.weekdayMaxStaff = config.weekdayMaxStaff;
    if (config.weekendMaxStaff !== undefined) inMemoryDb.weekendMaxStaff = config.weekendMaxStaff;

    const currentConfig: StaffingDemandConfig = {
      operatingStartTimeWeekend: inMemoryDb.operatingStartTimeWeekend || '06:30',
      operatingEndTimeWeekend: inMemoryDb.operatingEndTimeWeekend || '18:30',
      openingStaffCount: inMemoryDb.openingStaffCount !== undefined ? inMemoryDb.openingStaffCount : 1,
      closingStaffCount: inMemoryDb.closingStaffCount !== undefined ? inMemoryDb.closingStaffCount : 1,
      peakStartTime: inMemoryDb.peakStartTime || '11:30',
      peakEndTime: inMemoryDb.peakEndTime || '13:30',
      weekdayMaxStaff: inMemoryDb.weekdayMaxStaff !== undefined ? inMemoryDb.weekdayMaxStaff : 2,
      weekendMaxStaff: inMemoryDb.weekendMaxStaff !== undefined ? inMemoryDb.weekendMaxStaff : 2,
    };
    localStaffingDemandListeners.forEach(listener => listener(currentConfig));
    await saveDbForDate();
  }
};

// ============================================================================
// Punch In / Punch Out Attendance System (員工上下班與休息打卡紀錄)
// ============================================================================

export type PunchAction = 'in' | 'breakStart' | 'breakEnd' | 'out';

export interface PunchEvent {
  id: string;
  employeeId?: string | null;
  employeeName: string;
  workplace: string;
  action: PunchAction;
  timestamp: string; // ISO string
  date: string;      // "YYYY-MM-DD" (Asia/Taipei)
  timeStr: string;   // "HH:MM:SS" (Asia/Taipei)
  createdAt: number;
  latitude?: number | null;
  longitude?: number | null;
  distanceMeters?: number | null;
  deviceId?: string | null;
}

export interface WorkplaceGpsConfig {
  workplace: string;
  latitude: number;
  longitude: number;
  radiusMeters: number;
  gpsRequired: boolean;
  deviceBindingRequired: boolean;
}

export const DEFAULT_WORKPLACE_GPS_CONFIGS: Record<string, WorkplaceGpsConfig> = {
  '埔里酒廠門市': {
    workplace: '埔里酒廠門市',
    latitude: 23.9688,
    longitude: 120.9625,
    radiusMeters: 200,
    gpsRequired: true,
    deviceBindingRequired: true
  },
  '暨南大學門市': {
    workplace: '暨南大學門市',
    latitude: 23.9516,
    longitude: 120.9277,
    radiusMeters: 200,
    gpsRequired: true,
    deviceBindingRequired: true
  }
};

const DEVICE_TOKEN_KEY = 'scheduler_device_token_v1';

export const getOrCreateLocalDeviceToken = (): string => {
  if (typeof localStorage === 'undefined') return 'server-device';
  let token = localStorage.getItem(DEVICE_TOKEN_KEY);
  if (!token) {
    token =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? `DEV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
        : `DEV-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
    localStorage.setItem(DEVICE_TOKEN_KEY, token);
  }
  return token;
};

/**
 * Calculate straight-line distance in meters between two GPS coordinates (Haversine formula)
 */
export const calculateGpsDistanceMeters = (
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number => {
  const R = 6371000; // Earth radius in meters
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
};

const GPS_CONFIG_STORAGE_KEY = 'scheduler_workplace_gps_configs_v1';
let localGpsConfigListeners: ((configs: Record<string, WorkplaceGpsConfig>) => void)[] = [];

const getLocalWorkplaceGpsConfigs = (): Record<string, WorkplaceGpsConfig> => {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_WORKPLACE_GPS_CONFIGS };
  const raw = localStorage.getItem(GPS_CONFIG_STORAGE_KEY);
  if (!raw) return { ...DEFAULT_WORKPLACE_GPS_CONFIGS };
  try {
    const parsed = JSON.parse(raw) as Record<string, WorkplaceGpsConfig>;
    return { ...DEFAULT_WORKPLACE_GPS_CONFIGS, ...parsed };
  } catch {
    return { ...DEFAULT_WORKPLACE_GPS_CONFIGS };
  }
};

const saveLocalWorkplaceGpsConfigs = (configs: Record<string, WorkplaceGpsConfig>) => {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(GPS_CONFIG_STORAGE_KEY, JSON.stringify(configs));
  localGpsConfigListeners.forEach(l => l(configs));
};

export const subscribeToWorkplaceGpsConfigs = (
  callback: (configs: Record<string, WorkplaceGpsConfig>) => void
) => {
  localGpsConfigListeners.push(callback);
  callback(getLocalWorkplaceGpsConfigs());

  let unsubFirestore: (() => void) | null = null;
  if (isValidConfig && db) {
    try {
      const docRef = doc(db, 'settings', 'punch_gps_config');
      unsubFirestore = onSnapshot(
        docRef,
        (snap) => {
          if (snap.exists()) {
            const data = snap.data() as { configs?: Record<string, WorkplaceGpsConfig> };
            if (data.configs) {
              const merged = { ...DEFAULT_WORKPLACE_GPS_CONFIGS, ...data.configs };
              saveLocalWorkplaceGpsConfigs(merged);
            }
          }
        },
        (err) => {
          console.warn('Firestore punch_gps_config fallback to localStorage:', err);
        }
      );
    } catch (err) {
      console.warn('Failed to subscribe to punch_gps_config:', err);
    }
  }

  return () => {
    localGpsConfigListeners = localGpsConfigListeners.filter(l => l !== callback);
    if (unsubFirestore) unsubFirestore();
  };
};

export const saveWorkplaceGpsConfig = async (config: WorkplaceGpsConfig): Promise<void> => {
  const current = getLocalWorkplaceGpsConfigs();
  const updated = {
    ...current,
    [config.workplace]: config
  };
  saveLocalWorkplaceGpsConfigs(updated);

  if (isValidConfig && db) {
    try {
      const docRef = doc(db, 'settings', 'punch_gps_config');
      await setDoc(docRef, { configs: updated }, { merge: true });
    } catch (err) {
      console.warn('Failed to save punch_gps_config to Firestore:', err);
    }
  }
};

const PUNCH_STORAGE_KEY = 'scheduler_punch_events_v1';
let localPunchEventListeners: ((events: PunchEvent[]) => void)[] = [];

const getLocalPunchEvents = (): PunchEvent[] => {
  if (typeof localStorage === 'undefined') return [];
  const raw = localStorage.getItem(PUNCH_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as PunchEvent[];
    return Array.isArray(parsed) ? parsed.sort((a, b) => a.createdAt - b.createdAt) : [];
  } catch {
    return [];
  }
};

const saveLocalPunchEvents = (events: PunchEvent[]) => {
  if (typeof localStorage === 'undefined') return;
  const sorted = [...events].sort((a, b) => a.createdAt - b.createdAt);
  localStorage.setItem(PUNCH_STORAGE_KEY, JSON.stringify(sorted));
  localPunchEventListeners.forEach(listener => listener(sorted));
};

export const subscribeToPunchEvents = (callback: (events: PunchEvent[]) => void) => {
  localPunchEventListeners.push(callback);
  callback(getLocalPunchEvents());

  let unsubFirestore: (() => void) | null = null;
  if (isValidConfig && db) {
    try {
      const q = query(collection(db, 'punch_events'), orderBy('createdAt', 'asc'));
      unsubFirestore = onSnapshot(
        q,
        (snapshot) => {
          const items: PunchEvent[] = [];
          snapshot.forEach((docSnap) => {
            const data = docSnap.data();
            items.push({
              id: docSnap.id,
              employeeId: data.employeeId ?? null,
              employeeName: data.employeeName || '',
              workplace: data.workplace || '',
              action: data.action as PunchAction,
              timestamp: data.timestamp || '',
              date: data.date || '',
              timeStr: data.timeStr || '',
              createdAt: data.createdAt || 0,
              latitude: data.latitude ?? null,
              longitude: data.longitude ?? null,
              distanceMeters: data.distanceMeters ?? null,
              deviceId: data.deviceId ?? null
            });
          });
          saveLocalPunchEvents(items);
        },
        (error) => {
          console.warn('Firestore punch_events listener fallback to localStorage:', error);
        }
      );
    } catch (err) {
      console.warn('Failed to subscribe to Firestore punch_events, using localStorage:', err);
    }
  }

  return () => {
    localPunchEventListeners = localPunchEventListeners.filter(l => l !== callback);
    if (unsubFirestore) unsubFirestore();
  };
};

export const addPunchEvent = async (
  eventData: Omit<PunchEvent, 'id' | 'createdAt'>
): Promise<PunchEvent> => {
  const newEvent: PunchEvent = {
    ...eventData,
    id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `punch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now()
  };

  // Always update local cache immediately for instant UI responsiveness
  const current = getLocalPunchEvents();
  saveLocalPunchEvents([...current, newEvent]);

  if (isValidConfig && db) {
    try {
      await setDoc(doc(db, 'punch_events', newEvent.id), {
        employeeId: newEvent.employeeId ?? null,
        employeeName: newEvent.employeeName,
        workplace: newEvent.workplace,
        action: newEvent.action,
        timestamp: newEvent.timestamp,
        date: newEvent.date,
        timeStr: newEvent.timeStr,
        createdAt: newEvent.createdAt,
        latitude: newEvent.latitude ?? null,
        longitude: newEvent.longitude ?? null,
        distanceMeters: newEvent.distanceMeters ?? null,
        deviceId: newEvent.deviceId ?? null
      });
    } catch (err) {
      console.warn('Failed to sync punch event to Firestore, kept in localStorage:', err);
    }
  }

  return newEvent;
};

export const deletePunchEvent = async (id: string): Promise<void> => {
  const current = getLocalPunchEvents().filter(e => e.id !== id);
  saveLocalPunchEvents(current);

  if (isValidConfig && db) {
    try {
      await deleteDoc(doc(db, 'punch_events', id));
    } catch (err) {
      console.warn('Failed to delete punch event from Firestore:', err);
    }
  }
};





