import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  addSchedule,
  updateSchedule,
  deleteSchedule,
  addAvailability,
  deleteAvailability,
  updateStaffingTarget,
  syncActiveMonth,
  addEmployee,
  updateEmployee,
  deleteEmployee,
  renameEmployeeReferences,
  backfillEmployeeIdsQuietly,
  updateDayNote,
  updateEmployeeOrder,
  updateAvailability,
  updateMonthlyRevenues,
  updateMarkedEmptyCells
} from './services/scheduler';
import type { WorkSchedule, WorkerAvailability, Employee } from './services/scheduler';
import { useAuthRouting } from './hooks/useAuthRouting';
import { useScheduleData } from './hooks/useScheduleData';
import { useStaffingRules } from './hooks/useStaffingRules';
import { isValidConfig } from './firebase';
import workplaces from './config/workplaces.json';

import { COLOR_THEMES } from './utils/constants';
import {
  safeConfirm,
  formatDateString,
  getMonthGridDates,
  getDaysInMonth,
  calculateDuration,
  isOverEightHours,
  hasSevenConsecutiveDays,
  getColorFromName,
  isShiftActiveAtHour,
  getManagerNote,
  getWorkerNote,
  compareTimeStrings,
  checkDayStaffingRequirement
} from './utils/dateUtils';
import {
  normalizeEmployeeName,
  findEmployeeByName,
  findSameDayScheduleConflicts,
  findExactDuplicateSchedules,
  findOrphanedEmployeeNames
} from './utils/scheduleIntegrity';
import { exportToExcel, generateExcelWorkbook, generateExcelBuffer } from './utils/excelExport';

import { ContextMenu } from './components/modals/ContextMenu';
import { EmployeeModal } from './components/modals/EmployeeModal';
import { ShiftModal } from './components/modals/ShiftModal';
import { FTAssignModal } from './components/modals/FTAssignModal';

import { WorkerLogin } from './components/worker/WorkerLogin';
import { WorkerAvailForm } from './components/worker/WorkerAvailForm';
import { WorkerAvailModal } from './components/worker/WorkerAvailModal';
import { WorkerPunchView } from './components/worker/WorkerPunchView';
import { AutoScheduleModal } from './components/modals/AutoScheduleModal';
import { RuleScheduleModal } from './components/modals/RuleScheduleModal';
import { ClearScheduleModal } from './components/modals/ClearScheduleModal';
import type { ProposedSchedule } from './utils/autoScheduler';

import { ManagerLogin } from './components/manager/ManagerLogin';
import { ManagerHeader } from './components/manager/ManagerHeader';
import { ManagerCalendarView } from './components/manager/ManagerCalendarView';
import { ManagerGridView } from './components/manager/ManagerGridView';
import { ManagerEmployeeView } from './components/manager/ManagerEmployeeView';
import { ManagerCalculationView } from './components/manager/ManagerCalculationView';
import { ManagerSystemView } from './components/manager/ManagerSystemView';
import { ManagerAnalysisView } from './components/manager/ManagerAnalysisView';
import { ManagerComparisonView } from './components/manager/ManagerComparisonView';
import { ManagerPunchView } from './components/manager/ManagerPunchView';
import { ManagerSelectedDateDetail } from './components/manager/ManagerSelectedDateDetail';

declare const google: any;

export interface WorkerAvailConfig {
  date: string;
  startIdx: number;
  endIdx: number;
  workplace: string;
  notes: string;
}

function App() {
  // 1. Role routing & manager authentication
  const {
    activeRole,
    isAuthenticated,
    managerRole,
    passcodeInput,
    setPasscodeInput,
    loginError,
    navigateToRole,
    handleLogin,
    handleLogout
  } = useAuthRouting();

  // 2. Schedule, employee, and configuration data
  const {
    schedules,
    availabilities,
    staffingTargets,
    employees,
    deadlineDay,
    setDeadlineDay,
    startDay,
    setStartDay,
    allowMonthSwitch,
    setAllowMonthSwitch,
    operatingStartTime,
    setOperatingStartTime,
    operatingEndTime,
    setOperatingEndTime,
    shiftPresets,
    setShiftPresets,
    employeeOrder,
    setEmployeeOrder,
    erpDays,
    setErpDays,
    ptAvailMode,
    setPtAvailMode,
    filenamePrefix,
    setFilenamePrefix,
    staffingDemandConfig,
    setStaffingDemandConfig,
    markedEmptyCells,
    defaultShiftStart,
    defaultShiftEnd,
    timeSlots,
    analysisHoursRange
  } = useScheduleData();

  // Manager view sub-mode
  const [managerViewMode, setManagerViewMode] = useState<'calendar' | 'grid' | 'employees' | 'calculation' | 'system' | 'analysis' | 'comparison' | 'punch'>('calendar');

  const gridContainerRef = useRef<HTMLDivElement>(null);
  const [isScrolled, setIsScrolled] = useState(false);

  useEffect(() => {
    const handleScroll = () => {
      const scrollY = window.scrollY;
      if (scrollY > 80) {
        setIsScrolled(true);
      } else if (scrollY < 20) {
        setIsScrolled(false);
      }
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    const container = gridContainerRef.current;
    if (!container) return;

    const handleWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0) {
        e.preventDefault();
        container.scrollLeft += e.deltaY;
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', handleWheel);
    };
  }, [managerViewMode, activeRole, isAuthenticated]);

  // 3. Staffing calculation and revenue rules
  const {
    monthlyRevenues,
    setMonthlyRevenues,
    revenueStaffRules,
    setRevenueStaffRules,
    tempRules,
    setTempRules,
    getRecommendedStaff,
    handleApplyRevenuesToGlobalTargets
  } = useStaffingRules(analysisHoursRange);
  const [isEmployeeModalOpen, setIsEmployeeModalOpen] = useState(false);
  const [isAutoScheduleModalOpen, setIsAutoScheduleModalOpen] = useState(false);
  const [isRuleScheduleModalOpen, setIsRuleScheduleModalOpen] = useState(false);
  const [isClearScheduleModalOpen, setIsClearScheduleModalOpen] = useState(false);
  const [employeeFormMode, setEmployeeFormMode] = useState<'create' | 'edit'>('create');
  const [editingEmployeeId, setEditingEmployeeId] = useState<string | null>(null);
  const [isEmployeeSubmitting, setIsEmployeeSubmitting] = useState(false);
  const isEmployeeSubmittingRef = useRef(false);
  const [isShiftSubmitting, setIsShiftSubmitting] = useState(false);
  const isShiftSubmittingRef = useRef(false);
  const assigningAvailIdsRef = useRef<Set<string>>(new Set());
  const isBatchApplyingRef = useRef(false);
  const quietBackfillRanRef = useRef(false);

  const resolveEmployeeIdByName = (name?: string): string | undefined => {
    return findEmployeeByName(employees, name)?.id;
  };

  // Quietly backfill `employeeId` on unambiguous legacy schedules, availabilities, and punches
  // once per authenticated manager session so old name-based records seamlessly upgrade to IDs.
  useEffect(() => {
    if (activeRole !== 'manager' || !isAuthenticated) return;
    if (quietBackfillRanRef.current) return;
    if (employees.length === 0) return;
    if (schedules.length === 0 && availabilities.length === 0) return;

    const hasLegacyWithoutId =
      schedules.some(s => !s.employeeId) || availabilities.some(a => !a.employeeId);
    if (!hasLegacyWithoutId) {
      quietBackfillRanRef.current = true;
      return;
    }

    quietBackfillRanRef.current = true;
    backfillEmployeeIdsQuietly(employees, schedules, availabilities).catch((err) => {
      console.warn('Quiet employeeId backfill skipped:', err);
      quietBackfillRanRef.current = false;
    });
  }, [activeRole, isAuthenticated, employees, schedules, availabilities]);

  const [empName, setEmpName] = useState('');
  const [empPhone, setEmpPhone] = useState('');
  const [empStatus, setEmpStatus] = useState<'正式夥伴' | '兼職夥伴'>('兼職夥伴');
  const [empActive, setEmpActive] = useState<boolean>(true);
  const [empTrainingPos, setEmpTrainingPos] = useState<'餐吧' | 'POS機' | '後吧' | '收班' | '開早' | null>(null);
  const [empTrainedPoss, setEmpTrainedPoss] = useState<('餐吧' | 'POS機' | '後吧' | '收班' | '開早')[]>([]);
  const [empCertificates, setEmpCertificates] = useState<('FBI' | '黃金吧檯手')[]>([]);
  const [empIsNewcomer, setEmpIsNewcomer] = useState<boolean>(false);
  const [empIsOverseasStudent, setEmpIsOverseasStudent] = useState<boolean>(false);
  const [empIsSpecialPartner, setEmpIsSpecialPartner] = useState<boolean>(false);
  const [isUploadingExcel, setIsUploadingExcel] = useState<boolean>(false);
  const [uploadExcelStatus, setUploadExcelStatus] = useState<'idle' | 'success' | 'error' | 'noconfig'>('idle');
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);

  const [empSearch, setEmpSearch] = useState('');
  const [empStatusFilter, setEmpStatusFilter] = useState<'all' | '正式夥伴' | '儲備幹部' | '兼職夥伴' | '僑生兼職'>('all');
  const [empActiveFilter, setEmpActiveFilter] = useState<'all' | 'active' | 'inactive'>('active');

  const [workerName, setWorkerName] = useState(() => localStorage.getItem('scheduler_worker_name') || '');
  const [workerId, setWorkerId] = useState(() => localStorage.getItem('scheduler_worker_id') || '');
  const [isWorkerVerified, setIsWorkerVerified] = useState(() => localStorage.getItem('scheduler_worker_verified') === 'true' && !!localStorage.getItem('scheduler_worker_name'));
  const [workerTab, setWorkerTab] = useState<'availability' | 'punch'>('availability');

  const loggedInEmployee =
    (workerId
      ? employees.find(emp => emp.id === workerId && emp.active !== false)
      : undefined) ||
    employees.find(
      emp => emp.name.trim().toLowerCase() === workerName.trim().toLowerCase() && emp.active !== false
    );
  const isFullTime = loggedInEmployee?.status === '正式夥伴';

  // Keep logged-in worker's cached name synchronized if manager renamed the employee
  useEffect(() => {
    if (!isWorkerVerified || !loggedInEmployee) return;
    if (loggedInEmployee.id !== workerId) {
      setWorkerId(loggedInEmployee.id);
      localStorage.setItem('scheduler_worker_id', loggedInEmployee.id);
    }
    if (loggedInEmployee.name.trim() !== workerName.trim()) {
      const syncedName = loggedInEmployee.name.trim();
      setWorkerName(syncedName);
      localStorage.setItem('scheduler_worker_name', syncedName);
    }
  }, [isWorkerVerified, loggedInEmployee, workerId, workerName]);

  const [selectedWorkerName, setSelectedWorkerName] = useState('');
  const [workerPhoneInput, setWorkerPhoneInput] = useState('');
  const [workerVerifyError, setWorkerVerifyError] = useState('');

  const [availNotes, setAvailNotes] = useState('');
  const [availSelectedDates, setAvailSelectedDates] = useState<string[]>([]);
  const [isWorkerAvailModalOpen, setIsWorkerAvailModalOpen] = useState(false);
  const [availConfigs, setAvailConfigs] = useState<WorkerAvailConfig[]>([]);

  const [currentMonthStart, setCurrentMonthStart] = useState<Date>(() => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth() + 1, 1);
  });
  const [selectedDateStr, setSelectedDateStr] = useState<string>(() => {
    const today = new Date();
    const nextMonth = new Date(today.getFullYear(), today.getMonth() + 1, 1);
    return formatDateString(nextMonth);
  });
  const [exportStartDate, setExportStartDate] = useState<string>('');
  const [exportEndDate, setExportEndDate] = useState<string>('');
  const [exportWorkerComments, setExportWorkerComments] = useState<boolean>(() => {
    const saved = localStorage.getItem('scheduler_export_worker_comments');
    return saved === null ? true : saved === 'true';
  });

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<'create' | 'edit'>('create');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isFTAssignModalOpen, setIsFTAssignModalOpen] = useState(false);
  const [pendingAssignAvail, setPendingAssignAvail] = useState<WorkerAvailability | null>(null);

  const [contextMenu, setContextMenu] = useState<{
    x: number; y: number; schedule?: WorkSchedule; emptyCell?: { employeeName: string; dateStr: string };
  } | null>(null);

  const [employeeName, setEmployeeName] = useState('');
  const [workplace, setWorkplace] = useState(workplaces[0]?.name || '');
  const [startTime, setStartTime] = useState('09:00');
  const [endTime, setEndTime] = useState('17:00');
  const [notes, setNotes] = useState('');
  const [workerNotes, setWorkerNotes] = useState('');
  const [registerTime, setRegisterTime] = useState('');
  const [formOriginalStartTime, setFormOriginalStartTime] = useState<string | null>(null);
  const [formOriginalEndTime, setFormOriginalEndTime] = useState<string | null>(null);

  const [selectedDates, setSelectedDates] = useState<string[]>([]);
  const [singleDate, setSingleDate] = useState('');

  const pickerDates = getMonthGridDates(currentMonthStart);

  const [workerMonthStart, setWorkerMonthStart] = useState<Date>(() => {
    const today = new Date();
    return new Date(today.getFullYear(), today.getMonth() + 1, 1);
  });
  const workerNextMonthStart = workerMonthStart;

  const handleWorkerPrevMonth = () => {
    setWorkerMonthStart(prev => new Date(prev.getFullYear(), prev.getMonth() - 1, 1));
    setAvailSelectedDates([]);
  };

  const handleWorkerNextMonth = () => {
    setWorkerMonthStart(prev => new Date(prev.getFullYear(), prev.getMonth() + 1, 1));
    setAvailSelectedDates([]);
  };

  const workerCalendarGridDates = getMonthGridDates(workerNextMonthStart);
  const workerDaysInMonth = getDaysInMonth(workerNextMonthStart);

  const isWorkerEditable = useMemo(() => {
    if (allowMonthSwitch) return true;
    if (!workerName.trim()) return true;
    const targetMonthStr = formatDateString(workerNextMonthStart).substring(0, 7);
    const hasConfirmed = schedules.some(
      s => s.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() &&
        s.date.startsWith(targetMonthStr)
    );
    const todayNum = new Date().getDate();
    if (todayNum < startDay) return false;
    return (todayNum <= deadlineDay) || !hasConfirmed;
  }, [allowMonthSwitch, workerName, workerNextMonthStart, schedules, startDay, deadlineDay]);

  const handleTagClick = (pos: '餐吧' | 'POS機' | '後吧' | '收班' | '開早') => {
    if (empTrainingPos === pos) {
      setEmpTrainingPos(null);
      setEmpTrainedPoss(prev => (prev.includes(pos) ? prev : [...prev, pos]));
    } else if (empTrainedPoss.includes(pos)) {
      setEmpTrainedPoss(prev => prev.filter(p => p !== pos));
    } else {
      if (!empTrainingPos) {
        setEmpTrainingPos(pos);
      } else {
        setEmpTrainedPoss(prev => (prev.includes(pos) ? prev : [...prev, pos]));
        setEmpTrainingPos(null);
      }
    }
  };

  const handleDragStart = (e: React.DragEvent, pos: '餐吧' | 'POS機' | '後吧' | '收班' | '開早') => {
    e.dataTransfer.setData('text/plain', pos);
  };

  const handleDropToAvailable = (e: React.DragEvent) => {
    e.preventDefault();
    const pos = e.dataTransfer.getData('text/plain') as '餐吧' | 'POS機' | '後吧' | '收班' | '開早';
    if (!pos) return;
    if (empTrainingPos === pos) setEmpTrainingPos(null);
    setEmpTrainedPoss(prev => prev.filter(p => p !== pos));
  };

  const handleDropToTraining = (e: React.DragEvent) => {
    e.preventDefault();
    const pos = e.dataTransfer.getData('text/plain') as '餐吧' | 'POS機' | '後吧' | '收班' | '開早';
    if (!pos) return;
    setEmpTrainingPos(pos);
    setEmpTrainedPoss(prev => prev.filter(p => p !== pos));
  };

  const handleDropToTrained = (e: React.DragEvent) => {
    e.preventDefault();
    const pos = e.dataTransfer.getData('text/plain') as '餐吧' | 'POS機' | '後吧' | '收班' | '開早';
    if (!pos) return;
    if (empTrainingPos === pos) setEmpTrainingPos(null);
    setEmpTrainedPoss(prev => (prev.includes(pos) ? prev : [...prev, pos]));
  };

  const handleOpenEmployeeModal = (emp?: Employee) => {
    if (emp) {
      setEmployeeFormMode('edit');
      setEditingEmployeeId(emp.id);
      setEmpName(emp.name);
      setEmpPhone(emp.phone || '');
      setEmpStatus(emp.status);
      setEmpActive(emp.active !== false);
      setEmpIsNewcomer(emp.isNewcomer || false);
      setEmpIsOverseasStudent(emp.isOverseasStudent || false);
      setEmpIsSpecialPartner(emp.isSpecialPartner || false);
      setEmpTrainingPos(emp.trainingPosition || null);
      setEmpTrainedPoss(emp.trainedPositions || []);
      setEmpCertificates(emp.certificates || []);
    } else {
      setEmployeeFormMode('create');
      setEditingEmployeeId(null);
      setEmpName('');
      setEmpPhone('');
      setEmpStatus('兼職夥伴');
      setEmpActive(true);
      setEmpIsNewcomer(false);
      setEmpIsOverseasStudent(false);
      setEmpIsSpecialPartner(false);
      setEmpTrainingPos(null);
      setEmpTrainedPoss([]);
      setEmpCertificates([]);
    }
    setIsEmployeeModalOpen(true);
  };

  const handleEmployeeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isEmployeeSubmittingRef.current) return;

    const trimmedName = empName.trim();
    const trimmedPhone = empPhone.trim();
    if (!trimmedName) {
      alert('請輸入員工姓名');
      return;
    }
    if (!trimmedPhone) {
      alert('請輸入聯絡電話');
      return;
    }

    const normalizedName = normalizeEmployeeName(trimmedName);
    const duplicateNameEmp = employees.find(
      emp =>
        normalizeEmployeeName(emp.name) === normalizedName &&
        (employeeFormMode === 'create' || emp.id !== editingEmployeeId)
    );
    if (duplicateNameEmp) {
      alert(`員工名單中已存在相同姓名「${duplicateNameEmp.name}」${duplicateNameEmp.active === false ? '（已離職）' : ''}，請勿重複新增；如需修改資料請直接編輯原紀錄。`);
      return;
    }

    const cleanPhone = trimmedPhone.replace(/[-\s]/g, '');
    if (cleanPhone) {
      const duplicatePhoneEmp = employees.find(
        emp =>
          emp.active !== false &&
          (emp.phone || '').replace(/[-\s]/g, '') === cleanPhone &&
          (employeeFormMode === 'create' || emp.id !== editingEmployeeId)
      );
      if (duplicatePhoneEmp) {
        const proceed = safeConfirm(
          `注意：聯絡電話 ${trimmedPhone} 與現有在職夥伴「${duplicatePhoneEmp.name}」相同。\n\n請確認這不是重複建立同一位夥伴，確定仍要儲存嗎？`
        );
        if (!proceed) return;
      }
    }

    const payload = {
      name: trimmedName,
      phone: trimmedPhone,
      status: empStatus,
      active: empActive,
      isNewcomer: empIsNewcomer,
      isOverseasStudent: empStatus === '兼職夥伴' && !empIsSpecialPartner ? empIsOverseasStudent : false,
      isSpecialPartner: empStatus === '兼職夥伴' ? empIsSpecialPartner : false,
      trainingPosition: empTrainingPos,
      trainedPositions: empTrainedPoss,
      certificates: empCertificates
    };

    isEmployeeSubmittingRef.current = true;
    setIsEmployeeSubmitting(true);
    try {
      if (employeeFormMode === 'create') {
        await addEmployee(payload);
      } else if (employeeFormMode === 'edit' && editingEmployeeId) {
        const prevEmp = employees.find(emp => emp.id === editingEmployeeId);
        await updateEmployee(editingEmployeeId, payload);
        if (prevEmp && prevEmp.name.trim() !== trimmedName) {
          await renameEmployeeReferences(prevEmp.name, trimmedName, editingEmployeeId);
          if (normalizeEmployeeName(workerName) === normalizeEmployeeName(prevEmp.name)) {
            setWorkerName(trimmedName);
            localStorage.setItem('scheduler_worker_name', trimmedName);
          }
        }
      }
      setIsEmployeeModalOpen(false);
    } catch (error) {
      console.error("Failed to save employee:", error);
      alert("儲存員工失敗，請稍後再試。");
    } finally {
      isEmployeeSubmittingRef.current = false;
      setIsEmployeeSubmitting(false);
    }
  };

  const handleDeleteEmployee = async (id: string) => {
    if (safeConfirm("確定要刪除此員工嗎？這不會刪除已有的排班紀錄。")) {
      try {
        await deleteEmployee(id);
      } catch (error) {
        console.error("Failed to delete employee:", error);
      }
    }
  };


  useEffect(() => {
    if (currentMonthStart) {
      const year = currentMonthStart.getFullYear();
      const month = currentMonthStart.getMonth();
      const firstDay = new Date(year, month, 1);
      const lastDay = new Date(year, month + 1, 0);
      setExportStartDate(formatDateString(firstDay));
      setExportEndDate(formatDateString(lastDay));

      const monthStr = (month + 1).toString().padStart(2, '0');
      syncActiveMonth(`${year}-${monthStr}`);
    }
  }, [currentMonthStart]);

  const dbRestDates = useMemo(() => {
    if (!isFullTime || !workerName.trim()) return [];
    const targetMonthStr = formatDateString(workerNextMonthStart).substring(0, 7);
    const workerAvails = availabilities.filter(
      a => a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() &&
        a.date.startsWith(targetMonthStr)
    );
    if (workerAvails.length === 0) return [];

    const explicitRestDates = workerAvails
      .filter(a => a.startTime === '00:00' && a.endTime === '00:00')
      .map(a => a.date);

    const legacyWorkAvails = workerAvails.filter(a => !(a.startTime === '00:00' && a.endTime === '00:00'));
    if (legacyWorkAvails.length > 0) {
      const workDates = legacyWorkAvails.map(a => a.date);
      const daysInMonth = getDaysInMonth(workerNextMonthStart);
      const computedRestDates = daysInMonth
        .map(formatDateString)
        .filter(dateStr => !workDates.includes(dateStr));
      return Array.from(new Set([...explicitRestDates, ...computedRestDates])).sort();
    }

    return explicitRestDates.sort();
  }, [availabilities, workerName, isFullTime, workerNextMonthStart]);

  const lastSyncedDbRestDatesRef = useRef<string[]>([]);

  const affectedRecordsSummary = useMemo(() => {
    const scheduledKeys = new Set(
      schedules.map(s => `${s.employeeName.trim().toLowerCase()}|${s.date}`)
    );
    const availById = new Map(availabilities.map(a => [a.id, a]));
    const workAvailByKey = new Map<string, WorkerAvailability>();
    for (const a of availabilities) {
      if (a.startTime === '00:00' && a.endTime === '00:00') continue;
      const key = `${a.employeeName.trim().toLowerCase()}|${a.date}`;
      if (!workAvailByKey.has(key)) {
        workAvailByKey.set(key, a);
      }
    }

    const staleUnconfirmedAvails = availabilities.filter(a => {
      if (a.confirmed === true) return false;
      if (a.startTime === '00:00' && a.endTime === '00:00') return false;
      const key = `${a.employeeName.trim().toLowerCase()}|${a.date}`;
      return scheduledKeys.has(key);
    });

    const schedulesToRepair: { schedule: WorkSchedule; avail: WorkerAvailability; updates: Partial<WorkSchedule> }[] = [];
    for (const s of schedules) {
      const key = `${s.employeeName.trim().toLowerCase()}|${s.date}`;
      const matchedAvail = (s.availabilityId ? availById.get(s.availabilityId) : undefined) || workAvailByKey.get(key);
      if (!matchedAvail) continue;

      const updates: Partial<WorkSchedule> = {};
      if (s.availabilityId !== matchedAvail.id) {
        updates.availabilityId = matchedAvail.id;
      }
      const availNote = (matchedAvail.notes || '').trim();
      if (availNote && !(s.workerNotes || '').trim()) {
        updates.workerNotes = availNote;
        if ((s.managerNotes || '').trim() === availNote) {
          updates.managerNotes = '';
          if ((s.notes || '').trim() === availNote) {
            updates.notes = '';
          }
        }
      }
      if (Object.keys(updates).length > 0) {
        schedulesToRepair.push({ schedule: s, avail: matchedAvail, updates });
      }
    }

    const duplicateSchedules = findExactDuplicateSchedules(schedules);
    const orphanedEmployeeNames = findOrphanedEmployeeNames(
      employees,
      schedules,
      availabilities,
      employeeOrder,
      markedEmptyCells
    );

    return {
      staleUnconfirmedAvails,
      schedulesToRepair,
      duplicateSchedules,
      orphanedEmployeeNames
    };
  }, [schedules, availabilities, employees, employeeOrder, markedEmptyCells]);

  const handleRepairAffectedRecords = async () => {
    const { staleUnconfirmedAvails, schedulesToRepair, duplicateSchedules } = affectedRecordsSummary;
    const totalCount =
      duplicateSchedules.length + staleUnconfirmedAvails.length + schedulesToRepair.length;
    if (totalCount === 0) {
      alert('目前沒有發現需要修復的歷史異常紀錄！');
      return;
    }

    const proceed = safeConfirm(
      `偵測到以下歷史異常紀錄：\n` +
      `• 完全相同的重複排班班次：${duplicateSchedules.length} 筆（將保留一筆並刪除多餘重複）\n` +
      `• 已排班但仍顯示未確認的可用登記：${staleUnconfirmedAvails.length} 筆\n` +
      `• 缺少關聯或備註錯置的已確認排班：${schedulesToRepair.length} 筆\n\n` +
      `確定要立即修復這些紀錄嗎？`
    );
    if (!proceed) return;

    const deletedDupIds = new Set(duplicateSchedules.map(s => s.id));
    let removedDuplicates = 0;
    let repairedAvails = 0;
    let repairedSchedules = 0;
    try {
      for (const dup of duplicateSchedules) {
        await deleteSchedule(dup.id);
        removedDuplicates++;
      }
      for (const avail of staleUnconfirmedAvails) {
        await updateAvailability(avail.id, { confirmed: true });
        repairedAvails++;
      }
      for (const item of schedulesToRepair) {
        if (deletedDupIds.has(item.schedule.id)) continue;
        await updateSchedule(item.schedule.id, item.updates);
        repairedSchedules++;
      }
      alert(
        `✅ 修復完成！\n` +
        `已清除重複排班：${removedDuplicates} 筆\n` +
        `已標記確認登記：${repairedAvails} 筆\n` +
        `已修復排班關聯/備註：${repairedSchedules} 筆`
      );
    } catch (error) {
      console.error('Failed to repair affected records:', error);
      alert(
        `修復過程中發生錯誤（已清除重複 ${removedDuplicates} 筆、已修復登記 ${repairedAvails} 筆、排班 ${repairedSchedules} 筆），請重試。`
      );
    }
  };

  const handleMergeOrphanEmployee = async (orphanName: string, targetName: string) => {
    if (!orphanName.trim() || !targetName.trim()) return;
    const proceed = safeConfirm(
      `確定要將舊名稱「${orphanName}」的所有排班、可用登記、打卡紀錄與排序位置合併至「${targetName}」嗎？`
    );
    if (!proceed) return;

    try {
      const targetEmpId = resolveEmployeeIdByName(targetName);
      const res = await renameEmployeeReferences(orphanName, targetName, targetEmpId);
      alert(
        `✅ 合併完成！已將「${orphanName}」合併至「${targetName}」：\n` +
        `• 更新排班：${res.schedulesUpdated} 筆\n` +
        `• 更新可用登記：${res.availabilitiesUpdated} 筆\n` +
        `• 更新打卡紀錄：${res.punchEventsUpdated} 筆` +
        `${res.orderUpdated ? '\n• 已同步更新員工排序' : ''}` +
        `${res.markedCellsUpdated ? '\n• 已同步更新標記儲存格' : ''}`
      );
    } catch (error) {
      console.error('Failed to merge orphan employee:', error);
      alert('合併舊員工名稱失敗，請稍後再試。');
    }
  };

  const handleCleanOrphanOrderEntry = async (orphanName: string) => {
    const key = normalizeEmployeeName(orphanName);
    const nextOrder = employeeOrder.filter(name => normalizeEmployeeName(name) !== key);
    try {
      setEmployeeOrder(nextOrder);
      await updateEmployeeOrder(nextOrder);
      alert(`✅ 已自排序清單中移除殘留名稱「${orphanName}」。`);
    } catch (error) {
      console.error('Failed to clean orphan order entry:', error);
      alert('移除失敗，請稍後再試。');
    }
  };

  const handleRepairSingleSchedule = async (schedule: WorkSchedule) => {
    setContextMenu(null);
    const empKey = schedule.employeeName.trim().toLowerCase();
    const matchingUnconfirmedAvails = affectedRecordsSummary.staleUnconfirmedAvails.filter(
      a => a.employeeName.trim().toLowerCase() === empKey && a.date === schedule.date
    );
    const scheduleRepairItem = affectedRecordsSummary.schedulesToRepair.find(
      item => item.schedule.id === schedule.id
    );

    if (matchingUnconfirmedAvails.length === 0 && !scheduleRepairItem) {
      alert('此格紀錄目前正常，無須修復。');
      return;
    }

    try {
      for (const avail of matchingUnconfirmedAvails) {
        await updateAvailability(avail.id, { confirmed: true });
      }
      if (scheduleRepairItem) {
        await updateSchedule(schedule.id, scheduleRepairItem.updates);
      }
      alert(`✅ 已修復 ${schedule.employeeName} (${schedule.date}) 的紀錄！`);
    } catch (error) {
      console.error('Failed to repair single schedule:', error);
      alert('修復失敗，請重試。');
    }
  };

  const contextMenuHasCellIssue = useMemo(() => {
    const sched = contextMenu?.schedule;
    if (!sched) return false;
    const empKey = sched.employeeName.trim().toLowerCase();
    const hasUnconfirmed = affectedRecordsSummary.staleUnconfirmedAvails.some(
      a => a.employeeName.trim().toLowerCase() === empKey && a.date === sched.date
    );
    if (hasUnconfirmed) return true;
    return affectedRecordsSummary.schedulesToRepair.some(item => item.schedule.id === sched.id);
  }, [contextMenu, affectedRecordsSummary]);

  useEffect(() => {
    const isDbChanged = dbRestDates.length !== lastSyncedDbRestDatesRef.current.length ||
      !dbRestDates.every((d, i) => d === lastSyncedDbRestDatesRef.current[i]);

    if (isDbChanged) {
      lastSyncedDbRestDatesRef.current = dbRestDates;
      setAvailSelectedDates(dbRestDates);
    }
  }, [dbRestDates]);

  // Restore existing monthly note for Full-Time workers so re-submitting doesn't silently clear it
  useEffect(() => {
    if (!isFullTime || !workerName.trim()) return;
    const targetMonthStr = formatDateString(workerNextMonthStart).substring(0, 7);
    const existingNote = availabilities.find(
      a => a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() &&
        a.date.startsWith(targetMonthStr) &&
        a.notes &&
        a.notes.trim() !== ''
    )?.notes?.trim() || '';
    setAvailNotes(existingNote);
  }, [isFullTime, workerName, workerNextMonthStart]);

  const handleWorkerVerify = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedWorkerName) {
      setWorkerVerifyError('請選擇您的姓名');
      return;
    }
    const matchingEmp = employees.find(
      emp => emp.name === selectedWorkerName && emp.active !== false
    );
    if (!matchingEmp) {
      setWorkerVerifyError('找不到此員工資料，請聯絡主管。');
      return;
    }

    const cleanInput = workerPhoneInput.replace(/[-\s]/g, '');
    const cleanDb = (matchingEmp.phone || '').replace(/[-\s]/g, '');

    if (cleanInput && cleanInput === cleanDb) {
      setWorkerName(matchingEmp.name);
      setWorkerId(matchingEmp.id);
      setIsWorkerVerified(true);
      localStorage.setItem('scheduler_worker_name', matchingEmp.name);
      localStorage.setItem('scheduler_worker_id', matchingEmp.id);
      localStorage.setItem('scheduler_worker_verified', 'true');
      setWorkerVerifyError('');
      setWorkerPhoneInput('');
    } else {
      setWorkerVerifyError('電話號碼不正確，請重新輸入。');
    }
  };

  const handleWorkerLogout = () => {
    setWorkerName('');
    setWorkerId('');
    setIsWorkerVerified(false);
    setSelectedWorkerName('');
    localStorage.removeItem('scheduler_worker_name');
    localStorage.removeItem('scheduler_worker_id');
    localStorage.removeItem('scheduler_worker_verified');
  };


  const handleResetRevenues = async () => {
    if (safeConfirm('確定要清空所有時段的月營業額輸入數據嗎？')) {
      try {
        await updateMonthlyRevenues({});
      } catch (error) {
        console.error("Failed to reset monthly revenues: ", error);
      }
    }
  };

  const handleAddAvailability = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workerName.trim()) {
      alert('請先輸入您的姓名。');
      return;
    }

    if (!isWorkerEditable) {
      if (new Date().getDate() < startDay) {
        alert(`尚未開放下月排班登記。開放時間為每月 ${startDay} 日至 ${deadlineDay} 日。`);
      } else {
        alert(`已逾本月登記/修改截止時間（${deadlineDay}日），且已有已確認之排班，無法再進行登記。`);
      }
      return;
    }

    if (!isFullTime && availSelectedDates.length === 0) {
      alert('請至少選擇一個可用日期。');
      return;
    }

    if (!isFullTime) {
      handleOpenWorkerAvailModal();
      return;
    }

    if (isFullTime) {
      try {
        const nextMonthStr = formatDateString(workerNextMonthStart).substring(0, 7);
        const existingRecords = availabilities.filter(
          a => a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() &&
            a.date.startsWith(nextMonthStr)
        );

        for (const record of existingRecords) {
          await deleteAvailability(record.id);
        }

        const activeMonthDays = getDaysInMonth(workerNextMonthStart);
        const workDays = activeMonthDays
          .map(formatDateString)
          .filter(dateStr => !availSelectedDates.includes(dateStr));

        const confirmedScheduleDates = new Set(
          schedules
            .filter(
              s => s.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() &&
                s.date.startsWith(nextMonthStr)
            )
            .map(s => s.date)
        );

        const targetEmpId = loggedInEmployee?.id || resolveEmployeeIdByName(workerName);
        for (const dateStr of workDays) {
          await addAvailability({
            ...(targetEmpId ? { employeeId: targetEmpId } : {}),
            employeeName: workerName.trim(),
            date: dateStr,
            workplace: workplaces[0]?.name || '',
            startTime: defaultShiftStart,
            endTime: defaultShiftEnd,
            notes: availNotes.trim(),
            ...(confirmedScheduleDates.has(dateStr) ? { confirmed: true } : {})
          });
        }

        setAvailSelectedDates([]);
        setAvailNotes('');
        alert('已成功送出您的不克排班日期！');
      } catch (error) {
        console.error("Error saving availability: ", error);
        alert('送出可用日期失敗，請稍後再試。');
      }
      return;
    }
  };

  const handleOpenWorkerAvailModal = () => {
    if (!workerName.trim()) {
      alert('請先輸入您的姓名。');
      return;
    }

    if (availSelectedDates.length === 0) {
      alert('請至少選擇一個可用日期。');
      return;
    }

    const sortedDates = [...availSelectedDates].sort((a, b) => a.localeCompare(b));

    const initialConfigs: WorkerAvailConfig[] = sortedDates.map(date => {
      const inSession = availConfigs.find(c => c.date === date);
      if (inSession) return inSession;

      const dbRecord = availabilities.find(
        a => a.date === date && a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase()
      );
      if (dbRecord) {
        const startIdx = timeSlots.indexOf(dbRecord.startTime);
        const endIdx = timeSlots.indexOf(dbRecord.endTime);
        return {
          date,
          startIdx: startIdx >= 0 ? startIdx : 0,
          endIdx: endIdx >= 0 ? endIdx : timeSlots.length - 1,
          workplace: dbRecord.workplace || workplaces[0]?.name || '',
          notes: dbRecord.notes || ''
        };
      }

      const defStart = Math.max(0, timeSlots.indexOf(defaultShiftStart));
      const defEnd = Math.max(0, timeSlots.indexOf(defaultShiftEnd));
      return {
        date,
        startIdx: defStart,
        endIdx: defEnd >= 0 ? defEnd : timeSlots.length - 1,
        workplace: workplaces[0]?.name || '',
        notes: ''
      };
    });

    setAvailConfigs(initialConfigs);
    setIsWorkerAvailModalOpen(true);
  };

  const updateAvailConfig = (index: number, updates: Partial<WorkerAvailConfig>) => {
    setAvailConfigs(prev => prev.map((config, idx) => {
      if (idx === index) {
        const newConfig = { ...config, ...updates };
        if (newConfig.startIdx > newConfig.endIdx) {
          if (updates.startIdx !== undefined) {
            newConfig.endIdx = newConfig.startIdx;
          } else if (updates.endIdx !== undefined) {
            newConfig.startIdx = newConfig.endIdx;
          }
        }
        return newConfig;
      }
      return config;
    }));
  };

  const removeAvailConfig = (index: number) => {
    const configToRemove = availConfigs[index];
    if (!configToRemove) return;

    setAvailConfigs(prev => prev.filter((_, idx) => idx !== index));
    setAvailSelectedDates(prev => prev.filter(d => d !== configToRemove.date));
  };

  const handleSyncAllAvailConfigs = () => {
    if (availConfigs.length < 2) return;
    const base = availConfigs[0];
    setAvailConfigs(prev => prev.map((config, idx) => {
      if (idx === 0) return config;
      return {
        ...config,
        startIdx: base.startIdx,
        endIdx: base.endIdx,
        workplace: base.workplace
      };
    }));
  };

  const handleWorkerAvailModalSubmit = async () => {
    if (!workerName.trim()) {
      alert('請先輸入您的姓名。');
      return;
    }

    if (!isWorkerEditable) {
      if (new Date().getDate() < startDay) {
        alert(`尚未開放下月排班登記。開放時間為每月 ${startDay} 日至 ${deadlineDay} 日。`);
      } else {
        alert(`已逾本月登記/修改截止時間（${deadlineDay}日），且已有已確認之排班，無法再進行登記。`);
      }
      return;
    }

    if (availConfigs.length === 0) {
      alert('請至少選擇一個可用日期。');
      return;
    }

    const existingDates = availabilities
      .filter(a => a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase())
      .map(a => a.date);
    const activeDates = availConfigs.map(c => c.date);
    const allDates = Array.from(new Set([...existingDates, ...activeDates]));

    if (hasSevenConsecutiveDays(allDates)) {
      const proceed = safeConfirm(
        '⚠️ 注意：登記後將出現連續 7 天或以上的工作天。\n\n根據勞工法規，員工每 7 天中至少需有 1 天例假日，不可連續工作超過 6 天。\n\n確定仍要送出此可用時間嗎？'
      );
      if (!proceed) return;
    }

    try {
      for (const config of availConfigs) {
        const existing = availabilities.filter(
          a => a.date === config.date &&
            a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase()
        );
        for (const old of existing) {
          await deleteAvailability(old.id);
        }

        const targetEmpId = loggedInEmployee?.id || resolveEmployeeIdByName(workerName);
        await addAvailability({
          ...(targetEmpId ? { employeeId: targetEmpId } : {}),
          employeeName: workerName.trim(),
          date: config.date,
          workplace: config.workplace,
          startTime: timeSlots[config.startIdx],
          endTime: timeSlots[config.endIdx],
          notes: config.notes.trim()
        });
      }

      setIsWorkerAvailModalOpen(false);
      setAvailSelectedDates([]);
      setAvailConfigs([]);
      setTimeout(() => {
        alert('已成功送出您的可用時間！');
      }, 100);
    } catch (error) {
      console.error("Error saving availability: ", error);
      alert('送出可用時間失敗，請稍後再試。');
    }
  };

  const applyAvailabilitySubtraction = async (
    targetAvail: WorkerAvailability,
    _assignStart: string,
    _assignEnd: string
  ) => {
    if (!targetAvail) return;

    // Simply mark original worker availability as confirmed without splitting into extra fragment records
    await updateAvailability(targetAvail.id, {
      confirmed: true
    });
  };

  const handleInstantAssign = async (avail: WorkerAvailability) => {
    if (assigningAvailIdsRef.current.has(avail.id)) return;

    if (avail.startTime === '00:00' && avail.endTime === '00:00') {
      alert('此同仁此日登記為休假，無法直接指派排班！');
      return;
    }

    if (avail.confirmed === true || schedules.some(s => s.availabilityId === avail.id)) {
      alert('此登記時段已完成排班，請勿重複指派。');
      return;
    }

    const emp = employees.find(
      e => e.name.trim().toLowerCase() === avail.employeeName.trim().toLowerCase() && e.active !== false
    );
    const isFT = emp?.status === '正式夥伴';

    if (isFT) {
      setPendingAssignAvail(avail);
      setIsFTAssignModalOpen(true);
      return;
    }

    const { exactDuplicates, sameDayShifts } = findSameDayScheduleConflicts(
      schedules,
      avail.employeeName,
      avail.date,
      avail.startTime,
      avail.endTime
    );
    if (exactDuplicates.length > 0) {
      alert(`「${avail.employeeName}」在 ${avail.date} 已有相同時段（${avail.startTime}-${avail.endTime}）的排班，無法重複指派。`);
      await updateAvailability(avail.id, { confirmed: true });
      return;
    }
    if (sameDayShifts.length > 0) {
      const existingStr = sameDayShifts.map(s => `${s.startTime}-${s.endTime}`).join('、');
      const proceed = safeConfirm(
        `注意：「${avail.employeeName}」在 ${avail.date} 已有其他排班（${existingStr}）。\n\n確定仍要再新增一筆 ${avail.startTime}-${avail.endTime} 的班次嗎？`
      );
      if (!proceed) return;
    }

    assigningAvailIdsRef.current.add(avail.id);
    try {
      const daySchedules = schedules.filter(s => s.date === avail.date);
      let wouldExceedOrReach = false;
      let limitHour = -1;
      let limitCount = 0;
      let currentCount = 0;

      for (let hour = 0; hour < 24; hour++) {
        if (isShiftActiveAtHour(avail.startTime, avail.endTime, hour)) {
          const target = getStaffingTargetForHour(hour, avail.date);
          const current = daySchedules.filter(s => isShiftActiveAtHour(s.startTime, s.endTime, hour)).length;
          if (current >= target) {
            wouldExceedOrReach = true;
            limitHour = hour;
            limitCount = target;
            currentCount = current;
            break;
          }
        }
      }

      if (wouldExceedOrReach) {
        const confirmAssign = safeConfirm(
          `警告：該日期 ${avail.date} 在 ${limitHour}:00-${limitHour + 1}:00 的排班人數 (${currentCount}人) 已達到或超過目標上限 (${limitCount}人)。確定仍要指派此班次嗎？`
        );
        if (!confirmAssign) return;
      }

      const derivedColor = getColorFromName(avail.employeeName);
      const resolvedEmpId = avail.employeeId || emp?.id || resolveEmployeeIdByName(avail.employeeName);
      const payload = {
        ...(resolvedEmpId ? { employeeId: resolvedEmpId } : {}),
        title: avail.employeeName.trim(),
        employeeName: avail.employeeName.trim(),
        date: avail.date,
        workplace: avail.workplace,
        startTime: avail.startTime,
        endTime: avail.endTime,
        notes: '',
        workerNotes: avail.notes ? avail.notes.trim() : '',
        managerNotes: '',
        color: derivedColor,
        originalStartTime: avail.startTime,
        originalEndTime: avail.endTime,
        availabilityId: avail.id,
        scheduleSource: 'instant' as const
      };
      await addSchedule(payload);
      await applyAvailabilitySubtraction(avail, avail.startTime, avail.endTime);
    } catch (error) {
      console.error("Error doing instant assign: ", error);
      alert('自動排程失敗，請重試。');
    } finally {
      assigningAvailIdsRef.current.delete(avail.id);
    }
  };

  const executeFTAssign = async (avail: WorkerAvailability, shiftName: string, sTime: string, eTime: string) => {
    if (assigningAvailIdsRef.current.has(avail.id)) return;
    setIsFTAssignModalOpen(false);
    setPendingAssignAvail(null);

    if (avail.confirmed === true || schedules.some(s => s.availabilityId === avail.id)) {
      alert('此登記時段已完成排班，請勿重複指派。');
      return;
    }

    const { exactDuplicates, sameDayShifts } = findSameDayScheduleConflicts(
      schedules,
      avail.employeeName,
      avail.date,
      sTime,
      eTime
    );
    if (exactDuplicates.length > 0) {
      alert(`「${avail.employeeName}」在 ${avail.date} 已有相同時段（${sTime}-${eTime}）的排班，無法重複指派。`);
      await updateAvailability(avail.id, { confirmed: true });
      return;
    }
    if (sameDayShifts.length > 0) {
      const existingStr = sameDayShifts.map(s => `${s.startTime}-${s.endTime}`).join('、');
      const proceed = safeConfirm(
        `注意：「${avail.employeeName}」在 ${avail.date} 已有其他排班（${existingStr}）。\n\n確定仍要再新增一筆 ${sTime}-${eTime} 的班次嗎？`
      );
      if (!proceed) return;
    }

    assigningAvailIdsRef.current.add(avail.id);
    try {
      const daySchedules = schedules.filter(s => s.date === avail.date);
      let wouldExceedOrReach = false;
      let limitHour = -1;
      let limitCount = 0;
      let currentCount = 0;

      for (let hour = 0; hour < 24; hour++) {
        if (isShiftActiveAtHour(sTime, eTime, hour)) {
          const target = getStaffingTargetForHour(hour, avail.date);
          const current = daySchedules.filter(s => isShiftActiveAtHour(s.startTime, s.endTime, hour)).length;
          if (current >= target) {
            wouldExceedOrReach = true;
            limitHour = hour;
            limitCount = target;
            currentCount = current;
            break;
          }
        }
      }

      if (wouldExceedOrReach) {
        const confirmAssign = safeConfirm(
          `警告：該日期 ${avail.date} 在 ${limitHour}:00-${limitHour + 1}:00 的排班人數 (${currentCount}人) 已達到或超過目標上限 (${limitCount}人)。確定仍要指派此班次嗎？`
        );
        if (!confirmAssign) return;
      }

      const derivedColor = getColorFromName(avail.employeeName);
      const resolvedEmpId = avail.employeeId || resolveEmployeeIdByName(avail.employeeName);
      const payload = {
        ...(resolvedEmpId ? { employeeId: resolvedEmpId } : {}),
        title: avail.employeeName.trim(),
        employeeName: avail.employeeName.trim(),
        date: avail.date,
        workplace: avail.workplace,
        startTime: sTime,
        endTime: eTime,
        notes: '',
        workerNotes: avail.notes ? avail.notes.trim() : '',
        managerNotes: '',
        color: derivedColor,
        originalStartTime: sTime,
        originalEndTime: eTime,
        availabilityId: avail.id,
        scheduleSource: 'instant' as const,
        shiftType: shiftName
      };
      await addSchedule(payload);
      await applyAvailabilitySubtraction(avail, sTime, eTime);
    } catch (error) {
      console.error("Error doing full-time assign: ", error);
      alert('自動排程失敗，請重試。');
    } finally {
      assigningAvailIdsRef.current.delete(avail.id);
    }
  };

  const handleBatchApplyAutoSchedules = async (proposedSchedules: ProposedSchedule[]) => {
    if (isBatchApplyingRef.current) return;
    isBatchApplyingRef.current = true;
    try {
      const seenKeys = new Set(
        schedules.map(s => `${normalizeEmployeeName(s.employeeName)}|${s.date}`)
      );
      const seenAvailIds = new Set(
        schedules.map(s => s.availabilityId).filter(Boolean) as string[]
      );

      let createdCount = 0;
      let skippedCount = 0;

      for (const item of proposedSchedules) {
        const empDateKey = `${normalizeEmployeeName(item.employeeName)}|${item.date}`;
        const alreadyExists =
          (item.availabilityId && seenAvailIds.has(item.availabilityId)) ||
          seenKeys.has(empDateKey);

        if (alreadyExists) {
          skippedCount++;
          const targetAvail = availabilities.find(a => a.id === item.availabilityId);
          if (targetAvail && targetAvail.confirmed !== true) {
            await updateAvailability(targetAvail.id, { confirmed: true });
          }
          continue;
        }

        const targetAvail = availabilities.find(a => a.id === item.availabilityId);
        const resolvedEmpId = targetAvail?.employeeId || resolveEmployeeIdByName(item.employeeName);

        await addSchedule({
          ...(resolvedEmpId ? { employeeId: resolvedEmpId } : {}),
          title: item.employeeName.trim(),
          employeeName: item.employeeName.trim(),
          date: item.date,
          workplace: item.workplace,
          startTime: item.startTime,
          endTime: item.endTime,
          notes: '',
          managerNotes: '',
          workerNotes: item.workerNotes,
          color: item.color,
          originalStartTime: item.startTime,
          originalEndTime: item.endTime,
          availabilityId: item.availabilityId,
          scheduleSource: item.scheduleSource || 'rule',
          shiftType: item.shiftType
        });

        seenKeys.add(empDateKey);
        if (item.availabilityId) seenAvailIds.add(item.availabilityId);
        createdCount++;

        if (targetAvail) {
          await applyAvailabilitySubtraction(targetAvail, item.startTime, item.endTime);
        } else if (item.availabilityId) {
          await updateAvailability(item.availabilityId, { confirmed: true });
        }
      }
      alert(
        skippedCount > 0
          ? `成功建立 ${createdCount} 筆排班（已自動略過 ${skippedCount} 筆同日已存在的重複班次）！`
          : `成功為 ${createdCount} 筆登記建立排班，並將排定時段確認、剩餘時段精準扣除備用！`
      );
    } catch (error) {
      console.error("Error executing batch auto schedule: ", error);
      alert('批次建立自動排班失敗，請重試。');
    } finally {
      isBatchApplyingRef.current = false;
    }
  };

  const getIsDayUnderstaffed = (dateStr: string) => {
    const daySchedules = schedules.filter(s => s.date === dateStr);
    for (let hour = 6; hour <= 20; hour++) {
      const target = getStaffingTargetForHour(hour, dateStr);
      if (target > 0) {
        const current = daySchedules.filter(s => isShiftActiveAtHour(s.startTime, s.endTime, hour)).length;
        if (current < target) return true;
      }
    }
    return false;
  };

  const getDayStaffingRequirement = (dateStr: string) => {
    return checkDayStaffingRequirement(dateStr, schedules, {
      operatingStartTime,
      operatingEndTime,
      staffingDemandConfig,
      staffingTargets,
      getStaffingTargetForHour
    });
  };

  const getStaffingTargetForHour = (hour: number, dateStr?: string): number => {
    const targetDate = dateStr || selectedDateStr;
    const isWeekend = targetDate
      ? (new Date(targetDate + 'T00:00:00').getDay() === 0 || new Date(targetDate + 'T00:00:00').getDay() === 6)
      : false;

    const opStart = isWeekend ? (staffingDemandConfig.operatingStartTimeWeekend || '06:30') : (operatingStartTime || '06:30');
    const opEnd = isWeekend ? (staffingDemandConfig.operatingEndTimeWeekend || '18:30') : (operatingEndTime || '20:00');
    const [startH] = opStart.split(':').map(Number);
    const [endH, endM] = opEnd.split(':').map(Number);
    const endHourEffective = endM > 0 ? endH : endH - 1;

    // Outside store operating hours
    if (hour < startH || hour > endHourEffective) {
      return 0;
    }

    const maxCap = isWeekend ? staffingDemandConfig.weekendMaxStaff : staffingDemandConfig.weekdayMaxStaff;

    // Peak customer window check
    const peakStart = staffingDemandConfig.peakStartTime || '11:30';
    const peakEnd = staffingDemandConfig.peakEndTime || '13:30';
    const [psH, psM] = peakStart.split(':').map(Number);
    const [peH, peM] = peakEnd.split(':').map(Number);
    const pStartM = (psH || 0) * 60 + (psM || 0);
    const pEndM = (peH || 0) * 60 + (peM || 0);
    const hStartM = hour * 60;
    const hEndM = (hour + 1) * 60;
    const isPeak = Math.max(pStartM, hStartM) < Math.min(pEndM, hEndM);

    if (isPeak) {
      return maxCap;
    }

    if (hour === startH) {
      return Math.min(staffingDemandConfig.openingStaffCount, maxCap);
    }

    if (hour === endHourEffective) {
      return Math.min(staffingDemandConfig.closingStaffCount, maxCap);
    }

    // Regular non-peak mid hours: base target
    return Math.min(staffingDemandConfig.openingStaffCount, maxCap);
  };

  const toggleAvailDateSelection = (dateStr: string) => {
    if (availSelectedDates.includes(dateStr)) {
      setAvailSelectedDates(availSelectedDates.filter(d => d !== dateStr));
    } else {
      setAvailSelectedDates([...availSelectedDates, dateStr]);
    }
  };

  const handleSelectAvailAllDays = () => {
    setAvailSelectedDates(workerDaysInMonth.map(formatDateString));
  };

  const handleSelectAvailMonWedFri = () => {
    const mwf = workerDaysInMonth
      .filter(d => d.getDay() === 1 || d.getDay() === 3 || d.getDay() === 5)
      .map(formatDateString);
    setAvailSelectedDates(mwf);
  };

  const handleSelectAvailTueThu = () => {
    const tt = workerDaysInMonth
      .filter(d => d.getDay() === 2 || d.getDay() === 4)
      .map(formatDateString);
    setAvailSelectedDates(tt);
  };

  const handleClearAvailAllSelected = () => {
    setAvailSelectedDates([]);
  };

  const handleOpenAddModal = (defaultDateStr?: string) => {
    setModalMode('create');
    setEditingId(null);
    setEmployeeName('');
    setWorkplace(workplaces[0]?.name || '');
    setStartTime('09:00');
    setEndTime('17:00');
    setNotes('');
    setWorkerNotes('');
    setFormOriginalStartTime(null);
    setFormOriginalEndTime(null);

    if (defaultDateStr) {
      setSelectedDates([defaultDateStr]);
    } else {
      setSelectedDates([formatDateString(new Date())]);
    }
    setIsModalOpen(true);
  };

  const handleOpenEditModal = (schedule: WorkSchedule, e: React.MouseEvent) => {
    e.stopPropagation();
    setModalMode('edit');
    setEditingId(schedule.id);
    setEmployeeName(schedule.employeeName);
    setWorkplace(schedule.workplace || workplaces[0]?.name || '');
    setStartTime(schedule.startTime);
    setEndTime(schedule.endTime);
    setNotes(schedule.managerNotes ? getManagerNote(schedule) : '');
    setWorkerNotes(schedule.workerNotes !== undefined ? schedule.workerNotes : getWorkerNote(schedule));
    setSingleDate(schedule.date);
    setFormOriginalStartTime(schedule.originalStartTime || schedule.startTime);
    setFormOriginalEndTime(schedule.originalEndTime || schedule.endTime);

    const originalAvail = availabilities.find(a => a.id === schedule.availabilityId);
    if (originalAvail) {
      setRegisterTime(`${originalAvail.startTime} - ${originalAvail.endTime}`);
    } else {
      const fallbackAvail = availabilities.find(
        a => a.employeeName.trim().toLowerCase() === schedule.employeeName.trim().toLowerCase() && a.date === schedule.date
      );
      if (fallbackAvail) {
        setRegisterTime(`${fallbackAvail.startTime} - ${fallbackAvail.endTime}`);
      } else {
        setRegisterTime('');
      }
    }

    setIsModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isShiftSubmittingRef.current) return;

    if (!employeeName.trim() || !startTime || !endTime || !workplace) {
      alert('請填寫所有必要欄位。');
      return;
    }

    if (modalMode === 'create' && selectedDates.length === 0) {
      alert('請至少選擇一個排班日期。');
      return;
    }

    const targetName = employeeName.trim();

    // Prevent exact duplicate shifts and warn on same-day overlaps
    if (modalMode === 'create') {
      const uniqueDates = Array.from(new Set(selectedDates));
      const exactDupDates: string[] = [];
      const overlapDetails: string[] = [];

      for (const d of uniqueDates) {
        const { exactDuplicates, overlappingShifts, sameDayShifts } = findSameDayScheduleConflicts(
          schedules,
          targetName,
          d,
          startTime,
          endTime
        );
        if (exactDuplicates.length > 0) {
          exactDupDates.push(d);
        } else if (overlappingShifts.length > 0) {
          overlapDetails.push(`${d}（已有 ${overlappingShifts.map(s => `${s.startTime}-${s.endTime}`).join('、')}）`);
        } else if (sameDayShifts.length > 0) {
          overlapDetails.push(`${d}（已有 ${sameDayShifts.map(s => `${s.startTime}-${s.endTime}`).join('、')}）`);
        }
      }

      if (exactDupDates.length > 0) {
        alert(
          `⚠️ 無法重複排班：「${targetName}」在 ${exactDupDates.join('、')} 已經有完全相同的班次（${startTime}-${endTime}）。\n\n如需修改請直接點擊原班次編輯。`
        );
        return;
      }

      if (overlapDetails.length > 0) {
        const proceed = safeConfirm(
          `⚠️ 注意：「${targetName}」在以下日期已有排班：\n${overlapDetails.join('\n')}\n\n確定仍要新增 ${startTime}-${endTime} 的班次嗎？`
        );
        if (!proceed) return;
      }
    } else if (modalMode === 'edit' && editingId && singleDate) {
      const { exactDuplicates } = findSameDayScheduleConflicts(
        schedules,
        targetName,
        singleDate,
        startTime,
        endTime,
        editingId
      );
      if (exactDuplicates.length > 0) {
        alert(
          `⚠️ 無法儲存：「${targetName}」在 ${singleDate} 已經有另一筆完全相同的班次（${startTime}-${endTime}）。`
        );
        return;
      }
    }

    if (modalMode === 'create') {
      const existingScheduleDates = schedules
        .filter(s => s.employeeName.trim().toLowerCase() === targetName.toLowerCase())
        .map(s => s.date);
      const allScheduleDates = Array.from(new Set([...existingScheduleDates, ...selectedDates]));
      if (hasSevenConsecutiveDays(allScheduleDates)) {
        alert(`⚠️ 無法排班：為「${targetName}」排班後將出現連續 7 天或以上的班次。\n\n根據勞工法規，員工每 7 天中至少需有 1 天例假日，不可連續排班超過 6 天。\n\n請重新調整排班日期。`);
        return;
      }
    } else if (modalMode === 'edit' && editingId && singleDate) {
      const existingScheduleDates = schedules
        .filter(s => s.employeeName.trim().toLowerCase() === targetName.toLowerCase() && s.id !== editingId)
        .map(s => s.date);
      const allScheduleDates = Array.from(new Set([...existingScheduleDates, singleDate]));
      if (hasSevenConsecutiveDays(allScheduleDates)) {
        alert(`⚠️ 無法排班：為「${targetName}」修改後將出現連續 7 天或以上的班次。\n\n根據勞工法規，員工每 7 天中至少需有 1 天例假日，不可連續排班超過 6 天。\n\n請重新調整排班日期。`);
        return;
      }
    }

    if (isOverEightHours(startTime, endTime)) {
      const proceed = window.confirm(
        `⚠️ 注意：此班次（${startTime} - ${endTime}）扣除 1 小時休息後，有效工時超過 8 小時。\n\n建議單次排班不超過 8 小時（含休息共 9 小時）。\n\n確定仍要儲存此排班嗎？`
      );
      if (!proceed) return;
    }

    isShiftSubmittingRef.current = true;
    setIsShiftSubmitting(true);
    try {
      const derivedColor = getColorFromName(employeeName);
      const resolvedEmpId = resolveEmployeeIdByName(targetName);

      if (modalMode === 'create') {
        const uniqueDates = Array.from(new Set(selectedDates));
        for (const dateStr of uniqueDates) {
          const matchingAvail = availabilities.find(
            a => a.employeeName.trim().toLowerCase() === targetName.toLowerCase() &&
              a.date === dateStr &&
              !(a.startTime === '00:00' && a.endTime === '00:00')
          );
          const payload = {
            ...(resolvedEmpId || matchingAvail?.employeeId ? { employeeId: resolvedEmpId || matchingAvail?.employeeId } : {}),
            title: targetName,
            employeeName: targetName,
            date: dateStr,
            workplace,
            startTime,
            endTime,
            notes: notes.trim(),
            managerNotes: notes.trim(),
            workerNotes: matchingAvail?.notes?.trim() || workerNotes || '',
            color: derivedColor,
            originalStartTime: formOriginalStartTime || matchingAvail?.startTime || null,
            originalEndTime: formOriginalEndTime || matchingAvail?.endTime || null,
            ...(matchingAvail ? { availabilityId: matchingAvail.id } : {}),
            scheduleSource: 'manual' as const
          };
          await addSchedule(payload);
          if (matchingAvail && matchingAvail.confirmed !== true) {
            await updateAvailability(matchingAvail.id, { confirmed: true });
          }
        }
      } else if (modalMode === 'edit' && editingId) {
        const existingSchedule = schedules.find(s => s.id === editingId);
        const isTimeChanged = existingSchedule
          ? (existingSchedule.startTime !== startTime || existingSchedule.endTime !== endTime)
          : false;
        const editEmpId = resolvedEmpId || existingSchedule?.employeeId;

        const payload = {
          ...(editEmpId ? { employeeId: editEmpId } : {}),
          title: targetName,
          employeeName: targetName,
          date: singleDate,
          workplace,
          startTime,
          endTime,
          notes: notes.trim(),
          managerNotes: notes.trim(),
          workerNotes: workerNotes || '',
          color: derivedColor,
          originalStartTime: formOriginalStartTime || null,
          originalEndTime: formOriginalEndTime || null,
          markedBlue: isTimeChanged ? true : !!existingSchedule?.markedBlue,
          scheduleSource: existingSchedule?.scheduleSource || 'manual',
          ...(existingSchedule?.shiftType ? { shiftType: existingSchedule.shiftType } : {})
        };
        await updateSchedule(editingId, payload);
      }
      setIsModalOpen(false);
    } catch (error) {
      console.error("Error saving schedule: ", error);
      alert('儲存排程失敗，請稍後再試。');
    } finally {
      isShiftSubmittingRef.current = false;
      setIsShiftSubmitting(false);
    }
  };

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (safeConfirm('確定要刪除此排程紀錄嗎？')) {
      try {
        const scheduleToDelete = schedules.find(s => s.id === id);
        await deleteSchedule(id);
        if (scheduleToDelete) {
          const hasOtherScheduleSameDay = schedules.some(
            s => s.id !== id &&
              s.employeeName.trim().toLowerCase() === scheduleToDelete.employeeName.trim().toLowerCase() &&
              s.date === scheduleToDelete.date
          );
          if (!hasOtherScheduleSameDay) {
            const matchingAvails = availabilities.filter(
              a => (scheduleToDelete.availabilityId && a.id === scheduleToDelete.availabilityId) ||
                (a.employeeName.trim().toLowerCase() === scheduleToDelete.employeeName.trim().toLowerCase() &&
                  a.date === scheduleToDelete.date &&
                  !(a.startTime === '00:00' && a.endTime === '00:00') &&
                  a.confirmed === true)
            );
            for (const avail of matchingAvails) {
              await updateAvailability(avail.id, { confirmed: false });
            }
          }
        }
        setIsModalOpen(false);
      } catch (error) {
        console.error("Error deleting schedule: ", error);
      }
    }
  };

  const handleDeleteAvailability = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();

    if (!isWorkerEditable) {
      if (new Date().getDate() < startDay) {
        alert(`尚未開放下月排班登記。開放時間為每月 ${startDay} 日至 ${deadlineDay} 日。`);
      } else {
        alert(`已逾本月登記/修改截止時間（${deadlineDay}日），且已有已確認之排班，無法刪除登記。`);
      }
      return;
    }

    const avail = id.startsWith('virtual-off-') ? null : availabilities.find(a => a.id === id);
    const isRestDay = id.startsWith('virtual-off-') || (avail && avail.startTime === '00:00' && avail.endTime === '00:00');

    if (isRestDay) {
      const dateStr = id.startsWith('virtual-off-') ? id.replace('virtual-off-', '') : avail!.date;
      const targetMonthStr = dateStr.substring(0, 7);

      const workerAvails = availabilities.filter(
        a => a.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() && a.date.startsWith(targetMonthStr)
      );

      const workDates = workerAvails
        .filter(a => !(a.startTime === '00:00' && a.endTime === '00:00'))
        .map(a => a.date);

      const daysInMonth = getDaysInMonth(new Date(dateStr));
      const computedRestDates = daysInMonth
        .map(formatDateString)
        .filter(d => !workDates.includes(d));

      const legacyRestDates = workerAvails
        .filter(a => a.startTime === '00:00' && a.endTime === '00:00')
        .map(a => a.date);

      const allRestDates = Array.from(new Set([...computedRestDates, ...legacyRestDates]));

      if (allRestDates.length === 1 && allRestDates.includes(dateStr)) {
        if (safeConfirm(`這是您本月最後一個休假日期。變更此日期將會清除您本月的整月排班登記（避免因無休息日而違反連續工作規定）。確定要清除所有登記嗎？`)) {
          try {
            for (const record of workerAvails) {
              await deleteAvailability(record.id);
            }
          } catch (error) {
            console.error("Error clearing availabilities: ", error);
          }
        }
        return;
      }

      if (safeConfirm(`確定要將 ${dateStr} 的休假改為配合排班（${defaultShiftStart}-${defaultShiftEnd}）嗎？`)) {
        try {
          if (avail) {
            await deleteAvailability(avail.id);
          }
          const targetEmpId = loggedInEmployee?.id || resolveEmployeeIdByName(workerName);
          await addAvailability({
            ...(targetEmpId ? { employeeId: targetEmpId } : {}),
            employeeName: workerName.trim(),
            date: dateStr,
            workplace: workplaces[0]?.name || '',
            startTime: defaultShiftStart,
            endTime: defaultShiftEnd,
            notes: ''
          });
        } catch (error) {
          console.error("Error changing rest day to work day: ", error);
        }
      }
      return;
    }

    if (!avail) return;

    if (avail.employeeName.trim().toLowerCase() === workerName.trim().toLowerCase() && isFullTime) {
      if (safeConfirm(`確定要將 ${avail.date} 的工作登記改為休假嗎？`)) {
        try {
          await deleteAvailability(avail.id);
        } catch (error) {
          console.error("Error deleting availability: ", error);
        }
      }
    } else {
      if (safeConfirm('確定要刪除此可用時間登記嗎？')) {
        try {
          await deleteAvailability(avail.id);
        } catch (error) {
          console.error("Error deleting availability: ", error);
        }
      }
    }
  };

  const handleEditAvailability = (avail: WorkerAvailability) => {
    if (!isWorkerEditable) {
      if (new Date().getDate() < startDay) {
        alert(`尚未開放下月排班登記。開放時間為每月 ${startDay} 日至 ${deadlineDay} 日。`);
      } else {
        alert(`已逾本月登記/修改截止時間（${deadlineDay}日），且已有已確認之排班，無法修改登記。`);
      }
      return;
    }

    const startIdx = timeSlots.indexOf(avail.startTime);
    const endIdx = timeSlots.indexOf(avail.endTime);

    setAvailConfigs([
      {
        date: avail.date,
        startIdx: startIdx >= 0 ? startIdx : 0,
        endIdx: endIdx >= 0 ? endIdx : timeSlots.length - 1,
        workplace: avail.workplace || workplaces[0]?.name || '',
        notes: avail.notes || ''
      }
    ]);
    setAvailSelectedDates([avail.date]);
    setIsWorkerAvailModalOpen(true);
  };

  const getDayNote = (dateStr: string): string => {
    const match = staffingTargets.find(t => t.hour === 99 && t.date === dateStr);
    return match ? match.note || '' : '';
  };

  const handleUpdateDayNote = async (dateStr: string, note: string) => {
    try {
      await updateDayNote(dateStr, note);
    } catch (error) {
      console.error("Error updating day note: ", error);
    }
  };

  const handlePrevMonth = () => {
    const prev = new Date(currentMonthStart);
    prev.setMonth(prev.getMonth() - 1);
    setCurrentMonthStart(prev);
  };

  const handleNextMonth = () => {
    const next = new Date(currentMonthStart);
    next.setMonth(next.getMonth() + 1);
    setCurrentMonthStart(next);
  };

  const handleGoToToday = () => {
    const today = new Date();
    setSelectedDateStr(formatDateString(today));
    setCurrentMonthStart(new Date(today.getFullYear(), today.getMonth(), 1));
  };

  const toggleDateSelection = (dateStr: string) => {
    if (selectedDates.includes(dateStr)) {
      setSelectedDates(selectedDates.filter(d => d !== dateStr));
    } else {
      setSelectedDates([...selectedDates, dateStr]);
    }
  };

  const handleSelectAllDays = () => {
    setSelectedDates(getDaysInMonth(currentMonthStart).map(formatDateString));
  };

  const handleSelectMonWedFri = () => {
    const mwf = getDaysInMonth(currentMonthStart)
      .filter(d => d.getDay() === 1 || d.getDay() === 3 || d.getDay() === 5)
      .map(formatDateString);
    setSelectedDates(mwf);
  };

  const handleSelectTueThu = () => {
    const tt = getDaysInMonth(currentMonthStart)
      .filter(d => d.getDay() === 2 || d.getDay() === 4)
      .map(formatDateString);
    setSelectedDates(tt);
  };

  const handleClearAllSelected = () => {
    setSelectedDates([]);
  };

  const handleEmployeeNameChange = (newName: string) => {
    setEmployeeName(newName);
    if (!newName) return;

    const emp = employees.find(
      x => x.name.trim().toLowerCase() === newName.trim().toLowerCase() && x.active !== false
    );
    const isFT = emp?.status === '正式夥伴';

    if (isFT) {
      setStartTime(defaultShiftStart);
      setEndTime(defaultShiftEnd);

      const monthStr = formatDateString(currentMonthStart).substring(0, 7);
      const empMonthAvails = availabilities.filter(
        a => a.employeeName.trim().toLowerCase() === newName.trim().toLowerCase() &&
          a.date.startsWith(monthStr)
      );

      const activeMonthDays = getDaysInMonth(currentMonthStart);
      if (empMonthAvails.length > 0) {
        const workDates = empMonthAvails
          .filter(a => !(a.startTime === '00:00' && a.endTime === '00:00'))
          .map(a => a.date);
        setSelectedDates(workDates);
      } else {
        setSelectedDates(activeMonthDays.map(formatDateString));
      }
    } else {
      setStartTime('09:00');
      setEndTime('17:00');
    }
  };

  const getScheduleTheme = (schedule: WorkSchedule) => {
    if (schedule.markedBlue) return COLOR_THEMES.lightBlue;
    return COLOR_THEMES.indigo;
  };

  const handleToggleMarkBlue = async (schedule: WorkSchedule) => {
    try {
      await updateSchedule(schedule.id, { markedBlue: !schedule.markedBlue });
    } catch (err) {
      console.error('Failed to toggle mark blue:', err);
    }
    setContextMenu(null);
  };

  const handleToggleMarkEmptyCellBlue = async (employeeName: string, dateStr: string) => {
    const key = `${employeeName.trim().toLowerCase()}|${dateStr}`;
    const next = { ...markedEmptyCells };
    if (next[key]) {
      delete next[key];
    } else {
      next[key] = true;
    }
    try {
      await updateMarkedEmptyCells(next);
    } catch (err) {
      console.error('Failed to toggle mark empty cell blue:', err);
    }
    setContextMenu(null);
  };

  const monthGridDates = getMonthGridDates(currentMonthStart);
  const gridDates = getDaysInMonth(currentMonthStart);

  const allEmployees = useMemo(() => {
    const activeNames = employees
      .filter(e => e.active !== false)
      .map(e => e.name.trim());

    const gridDateSet = new Set(gridDates.map(d => formatDateString(d)));
    const scheduledNames = schedules
      .filter(s => s.date && gridDateSet.has(s.date))
      .map(s => s.employeeName.trim());

    const uniqueNames = Array.from(
      new Set([
        ...activeNames,
        ...scheduledNames
      ])
    ).filter(Boolean);

    return uniqueNames.sort((a, b) => {
      const idxA = employeeOrder.indexOf(a);
      const idxB = employeeOrder.indexOf(b);
      if (idxA !== -1 && idxB !== -1) {
        return idxA - idxB;
      }
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.localeCompare(b, 'zh-Hant');
    });
  }, [employees, schedules, gridDates, employeeOrder]);

  const handleMoveEmployeeUp = async (name: string) => {
    const currentOrder = [...allEmployees];
    const index = currentOrder.indexOf(name);
    if (index > 0) {
      currentOrder[index] = currentOrder[index - 1];
      currentOrder[index - 1] = name;
      setEmployeeOrder(currentOrder);
      try {
        await updateEmployeeOrder(currentOrder);
      } catch (error) {
        console.error("Failed to move employee up: ", error);
      }
    }
  };

  const handleMoveEmployeeDown = async (name: string) => {
    const currentOrder = [...allEmployees];
    const index = currentOrder.indexOf(name);
    if (index !== -1 && index < currentOrder.length - 1) {
      currentOrder[index] = currentOrder[index + 1];
      currentOrder[index + 1] = name;
      setEmployeeOrder(currentOrder);
      try {
        await updateEmployeeOrder(currentOrder);
      } catch (error) {
        console.error("Failed to move employee down: ", error);
      }
    }
  };

  const getSchedulesForDate = (dateStr: string) => {
    return schedules
      .filter(item => item.date === dateStr)
      .sort((a, b) => compareTimeStrings(a.startTime, b.startTime));
  };

  const getAvailabilitiesForDate = (dateStr: string) => {
    return availabilities
      .filter(item => item.date === dateStr && item.confirmed !== true)
      .sort((a, b) => compareTimeStrings(a.startTime, b.startTime));
  };

  const getDateTotalHours = (dateStr: string) => {
    const daySchedules = getSchedulesForDate(dateStr);
    const hours = daySchedules.reduce((sum, item) => sum + calculateDuration(item.startTime, item.endTime), 0);
    return Math.round(hours * 10) / 10;
  };

  const visibleSchedules = schedules.filter(item => {
    if (!item.date) return false;
    const [y, m] = item.date.split('-').map(Number);
    return y === currentMonthStart.getFullYear() && m === (currentMonthStart.getMonth() + 1);
  });

  const totalShifts = visibleSchedules.length;
  const totalHours = visibleSchedules.reduce((sum, item) => sum + calculateDuration(item.startTime, item.endTime), 0);
  const totalEmployees = new Set(visibleSchedules.map(item => item.employeeName.trim().toLowerCase()).filter(Boolean)).size;

  const handleExportToExcel = () => {
    exportToExcel({
      exportStartDate,
      exportEndDate,
      schedules,
      availabilities,
      allEmployees,
      employees,
      markedEmptyCells,
      getDayNote,
      erpDays,
      filenamePrefix,
      includeWorkerComments: exportWorkerComments
    });
  };

  const uploadToGoogleDrive = async (token: string, filename: string, blob: Blob) => {
    try {
      setIsUploadingExcel(true);
      setUploadExcelStatus('idle');

      const reader = new FileReader();
      reader.readAsArrayBuffer(blob);
      reader.onloadend = async () => {
        try {
          const arrayBuffer = reader.result as ArrayBuffer;
          const boundary = 'foo_bar_baz';
          const delimiter = `\r\n--${boundary}\r\n`;
          const closeDelimiter = `\r\n--${boundary}--`;

          const metadata = {
            name: filename,
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          };

          const metadataPart =
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            JSON.stringify(metadata);

          const mediaHeader =
            'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n' +
            'Content-Transfer-Encoding: base64\r\n\r\n';

          const base64Data = btoa(
            new Uint8Array(arrayBuffer).reduce((data, byte) => data + String.fromCharCode(byte), '')
          );

          const multipartBody =
            delimiter +
            metadataPart +
            delimiter +
            mediaHeader +
            base64Data +
            closeDelimiter;

          const uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
          const res = await fetch(uploadUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartBody
          });

          if (!res.ok) {
            const errorText = await res.text();
            throw new Error(`Google Drive API responded with status ${res.status}: ${errorText}`);
          }

          setUploadExcelStatus('success');
          alert(`已成功將排班表備份至您的 Google 雲端硬碟！☁️\n檔案名稱: ${filename}`);

          setTimeout(() => {
            setUploadExcelStatus('idle');
          }, 3000);

        } catch (innerErr: any) {
          console.error('Constructing Google Drive upload body failed:', innerErr);
          setUploadExcelStatus('error');
          alert(`備份至 Google Drive 失敗，請稍後再試。\n錯誤原因: ${innerErr?.message || innerErr}`);
        }
      };

      reader.onerror = () => {
        throw new Error('FileReader failed to read the Excel Blob.');
      };

    } catch (error: any) {
      console.error('Google Drive upload failed:', error);
      setUploadExcelStatus('error');
      alert(`備份至 Google Drive 失敗，請確認您的網路連線與授權狀態。\n錯誤原因: ${error?.message || error}`);
    } finally {
      setIsUploadingExcel(false);
    }
  };

  const handleUploadToStorage = async () => {
    const result = generateExcelWorkbook({
      exportStartDate,
      exportEndDate,
      schedules,
      availabilities,
      allEmployees,
      employees,
      markedEmptyCells,
      getDayNote,
      erpDays,
      filenamePrefix,
      includeWorkerComments: exportWorkerComments
    });
    if (!result) return;

    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;

    if (!clientId) {
      setUploadExcelStatus('noconfig');
      alert('Google OAuth 2.0 Client ID 尚未設定，無法進行備份。\n請至 .env.local 檔案中填寫 VITE_GOOGLE_CLIENT_ID。');
      return;
    }

    const excelBuffer = await generateExcelBuffer(result.wb);
    const excelBlob = new Blob([excelBuffer.buffer as ArrayBuffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });

    if (googleAccessToken) {
      uploadToGoogleDrive(googleAccessToken, result.filename, excelBlob);
      return;
    }

    try {
      if (typeof google === 'undefined' || !google.accounts || !google.accounts.oauth2) {
        alert('無法載入 Google 驗證模組，請確認您的網路連線或 index.html 的 script 載入是否正常。');
        return;
      }

      const tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: 'https://www.googleapis.com/auth/drive.file',
        callback: (tokenResponse: any) => {
          if (tokenResponse.error) {
            console.error('Google Auth Token Client returned error:', tokenResponse);
            alert('Google 授權驗證失敗，無法備份。');
            return;
          }
          if (tokenResponse.access_token) {
            setGoogleAccessToken(tokenResponse.access_token);
            uploadToGoogleDrive(tokenResponse.access_token, result.filename, excelBlob);
          }
        },
      });

      tokenClient.requestAccessToken({ prompt: 'consent' });
    } catch (err) {
      console.error('Failed to initialize Google GSI Client:', err);
      alert('Google 登入驗證初始化失敗，請稍後再試。');
    }
  };

  const getWorkerDisplayAvailabilities = () => {
    const cleanWorkerName = workerName.trim().toLowerCase();
    if (!cleanWorkerName) return [];

    const workerAvails = availabilities.filter(
      a => a.employeeName.trim().toLowerCase() === cleanWorkerName
    );

    if (!isFullTime) {
      const nextMonthStr = formatDateString(workerNextMonthStart).substring(0, 7);
      return workerAvails.filter(a => a.date.startsWith(nextMonthStr));
    }

    const registeredMonths = Array.from(
      new Set(
        workerAvails
          .filter(a => !(a.startTime === '00:00' && a.endTime === '00:00'))
          .map(a => a.date.substring(0, 7))
      )
    );

    const computedOffDays: any[] = [];

    for (const monthStr of registeredMonths) {
      const [year, month] = monthStr.split('-').map(Number);
      const monthStartDate = new Date(year, month - 1, 1);
      const daysInMonth = getDaysInMonth(monthStartDate);

      const workDates = workerAvails
        .filter(a => a.date.startsWith(monthStr) && !(a.startTime === '00:00' && a.endTime === '00:00'))
        .map(a => a.date);

      const offDates = daysInMonth
        .map(formatDateString)
        .filter(dateStr => !workDates.includes(dateStr));

      const monthNote = workerAvails.find(a => a.date.startsWith(monthStr) && a.notes && a.notes.trim())?.notes || '';

      for (const offDate of offDates) {
        computedOffDays.push({
          id: `virtual-off-${offDate}`,
          employeeName: workerName,
          date: offDate,
          workplace: '不克排班',
          startTime: '00:00',
          endTime: '00:00',
          notes: monthNote || '休假',
          isVirtual: true
        });
      }
    }

    const legacyOffDays = workerAvails.filter(a => a.startTime === '00:00' && a.endTime === '00:00');
    const allOffDays = [...computedOffDays];
    for (const legacy of legacyOffDays) {
      if (!allOffDays.some(o => o.date === legacy.date)) {
        allOffDays.push(legacy);
      }
    }

    return allOffDays;
  };

  return (
    <div className="min-h-screen text-[#3E2723] font-sans pb-12">
      {/* Sticky Top Header Bar - Constant Height */}
      <header
        className={`sticky top-0 z-40 w-full transition-all duration-300 ease-out ${isScrolled
            ? 'bg-[#FAF7F2]/95 backdrop-blur-md border-b border-[#DAC0A3]/60 shadow-md py-3 px-4 md:px-8'
            : 'bg-transparent py-4 md:py-6 px-4 md:px-8'
          }`}
      >
        <div
          className={`max-w-7xl mx-auto transition-all duration-300 ease-out flex flex-col md:flex-row justify-between items-start md:items-center gap-4 ${isScrolled
              ? 'bg-transparent p-4 md:p-5 rounded-none border-transparent shadow-none'
              : 'bg-white/70 p-6 md:p-8 rounded-2xl border border-[#DAC0A3]/50 backdrop-blur-md shadow-sm relative overflow-hidden'
            }`}
        >
          {/* Background blur circle when at top */}
          {!isScrolled && (
            <div className="absolute top-0 right-0 w-80 h-80 bg-[#8D6E63]/8 rounded-full blur-3xl -translate-y-1/2 translate-x-1/4 pointer-events-none transition-opacity duration-300"></div>
          )}

          <div className="space-y-1.5 z-10">
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-2xl md:text-3xl font-extrabold tracking-tight bg-gradient-to-r from-[#5D4037] via-[#8D6E63] to-[#A1887F] bg-clip-text text-transparent flex items-center gap-2">
                {import.meta.env.VITE_APP_TITLE ? `${import.meta.env.VITE_APP_TITLE} ` : ''}精品咖啡館 ☕ 夥伴排班系統
              </h1>
              {isValidConfig ? (
                <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-600/10 border border-emerald-600/20 text-[#2E7D32]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#2E7D32] animate-ping"></span>
                  雲端同步已啟用
                </span>
              ) : (
                <span className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[#8D6E63]/10 border border-[#8D6E63]/20 text-[#6D4C41]">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#8D6E63]"></span>
                  本機儲存 (LocalStorage)
                </span>
              )}
            </div>
            {!isScrolled && (
              <p className="text-[#6D4C41]/80 text-xs md:text-sm font-medium animate-fade-in">
                提供排班夥伴登記可用時段與店長排班規劃，支援咖啡館人力覆蓋率與工時即時同步。
              </p>
            )}
          </div>

          {activeRole === 'manager' && isAuthenticated && (
            <div className="z-10 flex items-center gap-2 w-full md:w-auto">
              <button
                onClick={() => handleOpenAddModal(selectedDateStr)}
                className="bg-[#795548] hover:bg-[#6D4C41] text-white font-semibold px-4 py-2.5 rounded-xl shadow-md shadow-[#795548]/15 transition-all hover:-translate-y-0.5 active:translate-y-0 flex items-center justify-center gap-2 cursor-pointer text-xs"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 4v16m8-8H4" />
                </svg>
                新增排班紀錄
              </button>
              <button
                onClick={handleLogout}
                className="bg-white hover:bg-[#FAF7F2] border border-[#E5DCD5] text-[#5D4037] hover:text-[#3E2723] font-semibold px-3.5 py-2.5 rounded-xl transition-all shadow-sm flex items-center justify-center gap-1.5 cursor-pointer text-xs"
                title="登出管理模式"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 01-3-3h4a3 3 0 013 3v1" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </header>

      <div className="max-w-7xl mx-auto p-4 md:p-8 space-y-6">

        {/* Role Switcher */}
        {isAuthenticated && (
          <div className="flex justify-center">
            <div className="bg-white/60 p-1.5 rounded-2xl border border-[#DAC0A3]/50 backdrop-blur-md flex gap-2 shadow-sm">
              <button
                onClick={() => navigateToRole('worker')}
                className={`px-6 py-2.5 rounded-xl text-sm font-bold transition-all flex items-center gap-2 cursor-pointer ${activeRole === 'worker'
                  ? 'bg-[#6D4C41] text-white shadow-md shadow-[#6D4C41]/15'
                  : 'text-[#8D6E63] hover:text-[#5D4037] hover:bg-[#F5EBE6]/60'
                  }`}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                </svg>
                員工：登記可用時間
              </button>
              <button
                onClick={() => navigateToRole('manager')}
                className={`px-6 py-2.5 rounded-xl text-sm font-bold transition-all flex items-center gap-2 cursor-pointer ${activeRole === 'manager'
                  ? 'bg-[#6D4C41] text-white shadow-md shadow-[#6D4C41]/15'
                  : 'text-[#8D6E63] hover:text-[#5D4037] hover:bg-[#F5EBE6]/60'
                  }`}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" />
                </svg>
                主管：排班規劃中心
              </button>
            </div>
          </div>
        )}

        {/* WORKER ROLE VIEW */}
        {activeRole === 'worker' && (
          !isWorkerVerified ? (
            <WorkerLogin
              employees={employees}
              selectedWorkerName={selectedWorkerName}
              setSelectedWorkerName={setSelectedWorkerName}
              workerPhoneInput={workerPhoneInput}
              setWorkerPhoneInput={setWorkerPhoneInput}
              workerVerifyError={workerVerifyError}
              onVerify={handleWorkerVerify}
            />
          ) : (
            <div className="space-y-6">
              {/* Worker Identity & Sub-Tab Switcher Banner */}
              <div className="glass-panel p-5 sm:p-6 rounded-2xl border border-[#DAC0A3]/50 flex flex-col md:flex-row items-center gap-4 justify-between shadow-sm">
                <div className="space-y-1 text-center md:text-left">
                  <h2 className="text-lg font-bold text-[#3E2723] flex items-center justify-center md:justify-start gap-2">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#2E7D32]"></span>
                    員工身分已驗證
                  </h2>
                  <p className="text-xs text-[#6D4C41]">
                    您目前是以「<span className="font-extrabold text-[#3E2723]">{workerName}</span>」的身分使用夥伴系統
                  </p>
                </div>

                {/* Worker Sub-Tabs: 登記可用時間 | 員工打卡 */}
                <div className="flex flex-wrap items-center justify-center gap-2.5 w-full md:w-auto">
                  <div className="flex items-center gap-1.5 bg-[#FAF7F2] p-1.5 rounded-xl border border-[#DAC0A3]/60 shadow-2xs">
                    <button
                      type="button"
                      onClick={() => setWorkerTab('availability')}
                      className={`px-4 py-2 rounded-lg text-xs sm:text-sm font-extrabold transition-all cursor-pointer flex items-center gap-1.5 ${workerTab === 'availability'
                          ? 'bg-[#245f47] text-white shadow-sm'
                          : 'text-[#315a48] hover:bg-white'
                        }`}
                    >
                      <span>📅</span>
                      <span>登記可用時間</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setWorkerTab('punch')}
                      className={`px-4 py-2 rounded-lg text-xs sm:text-sm font-extrabold transition-all cursor-pointer flex items-center gap-1.5 ${workerTab === 'punch'
                          ? 'bg-[#245f47] text-white shadow-sm'
                          : 'text-[#315a48] hover:bg-white'
                        }`}
                    >
                      <span>⏱️</span>
                      <span>員工打卡</span>
                    </button>
                  </div>

                  <button
                    onClick={handleWorkerLogout}
                    className="bg-white hover:bg-red-50 border border-[#E5DCD5] text-[#5D4037] hover:text-red-650 font-semibold px-4 py-2 rounded-xl transition-all cursor-pointer text-center text-xs sm:text-sm shadow-sm"
                  >
                    切換/變更身分
                  </button>
                </div>
              </div>

              {workerTab === 'punch' ? (
                <WorkerPunchView
                  workerName={workerName}
                  loggedInEmployee={loggedInEmployee}
                  employees={employees}
                  schedules={schedules}
                />
              ) : (
                <WorkerAvailForm
                  workerName={workerName}
                  isFullTime={isFullTime}
                  workerNextMonthStart={workerNextMonthStart}
                  isWorkerEditable={isWorkerEditable}
                  startDay={startDay}
                  deadlineDay={deadlineDay}
                  availSelectedDates={availSelectedDates}
                  workerCalendarGridDates={workerCalendarGridDates}
                  availNotes={availNotes}
                  setAvailNotes={setAvailNotes}
                  onWorkerLogout={handleWorkerLogout}
                  onAddAvailability={handleAddAvailability}
                  onOpenWorkerAvailModal={handleOpenWorkerAvailModal}
                  toggleAvailDateSelection={toggleAvailDateSelection}
                  handleSelectAvailMonWedFri={handleSelectAvailMonWedFri}
                  handleSelectAvailTueThu={handleSelectAvailTueThu}
                  handleSelectAvailAllDays={handleSelectAvailAllDays}
                  handleClearAvailAllSelected={handleClearAvailAllSelected}
                  getWorkerDisplayAvailabilities={getWorkerDisplayAvailabilities}
                  handleEditAvailability={handleEditAvailability}
                  handleDeleteAvailability={handleDeleteAvailability}
                  allowMonthSwitch={allowMonthSwitch}
                  onWorkerPrevMonth={handleWorkerPrevMonth}
                  onWorkerNextMonth={handleWorkerNextMonth}
                />
              )}
            </div>
          )
        )}

        {/* MANAGER ROLE VIEW */}
        {activeRole === 'manager' && (
          !isAuthenticated ? (
            <ManagerLogin
              passcodeInput={passcodeInput}
              setPasscodeInput={setPasscodeInput}
              loginError={loginError}
              onLogin={handleLogin}
            />
          ) : (
            <div className="space-y-6">
              <ManagerHeader
                currentMonthStart={currentMonthStart}
                managerViewMode={managerViewMode}
                setManagerViewMode={setManagerViewMode}
                handleGoToToday={handleGoToToday}
                handlePrevMonth={handlePrevMonth}
                handleNextMonth={handleNextMonth}
                totalShifts={totalShifts}
                totalHours={totalHours}
                totalEmployees={totalEmployees}
                managerRole={managerRole}
              />

              {managerViewMode === 'employees' ? (
                <ManagerEmployeeView
                  employees={employees}
                  empSearch={empSearch}
                  setEmpSearch={setEmpSearch}
                  empActiveFilter={empActiveFilter}
                  setEmpActiveFilter={setEmpActiveFilter}
                  empStatusFilter={empStatusFilter}
                  setEmpStatusFilter={setEmpStatusFilter}
                  handleOpenEmployeeModal={handleOpenEmployeeModal}
                  handleDeleteEmployee={handleDeleteEmployee}
                />
              ) : managerViewMode === 'punch' ? (
                <ManagerPunchView
                  currentMonthStart={currentMonthStart}
                  employees={employees}
                  schedules={schedules}
                />
              ) : managerViewMode === 'calculation' ? (
                <ManagerCalculationView
                  revenueStaffRules={revenueStaffRules}
                  monthlyRevenues={monthlyRevenues}
                  setMonthlyRevenues={setMonthlyRevenues}
                  staffingTargets={staffingTargets}
                  analysisHoursRange={analysisHoursRange}
                  handleApplyRevenuesToGlobalTargets={handleApplyRevenuesToGlobalTargets}
                  handleResetRevenues={handleResetRevenues}
                  getRecommendedStaff={getRecommendedStaff}
                  updateMonthlyRevenues={updateMonthlyRevenues}
                />
              ) : managerViewMode === 'analysis' ? (
                <ManagerAnalysisView
                  currentMonthStart={currentMonthStart}
                  schedules={schedules}
                  employees={employees}
                  analysisHoursRange={analysisHoursRange}
                  totalHours={totalHours}
                  getStaffingTargetForHour={getStaffingTargetForHour}
                />
              ) : managerViewMode === 'comparison' && managerRole === 'admin' ? (
                <ManagerComparisonView
                  currentMonthStart={currentMonthStart}
                  setCurrentMonthStart={setCurrentMonthStart}
                  availabilities={availabilities}
                  schedules={schedules}
                  employees={employees}
                  staffingTargets={staffingTargets}
                  analysisHoursRange={analysisHoursRange}
                  shiftPresets={shiftPresets}
                  operatingStartTime={operatingStartTime}
                  operatingEndTime={operatingEndTime}
                  staffingDemandConfig={staffingDemandConfig}
                />
              ) : managerViewMode === 'system' ? (
                <ManagerSystemView
                  operatingStartTime={operatingStartTime}
                  setOperatingStartTime={setOperatingStartTime}
                  operatingEndTime={operatingEndTime}
                  setOperatingEndTime={setOperatingEndTime}
                  startDay={startDay}
                  setStartDay={setStartDay}
                  deadlineDay={deadlineDay}
                  setDeadlineDay={setDeadlineDay}
                  allowMonthSwitch={allowMonthSwitch}
                  setAllowMonthSwitch={setAllowMonthSwitch}
                  shiftPresets={shiftPresets}
                  setShiftPresets={setShiftPresets}
                  tempRules={tempRules}
                  setTempRules={setTempRules}
                  setRevenueStaffRules={setRevenueStaffRules}
                  erpDays={erpDays}
                  setErpDays={setErpDays}
                  ptAvailMode={ptAvailMode}
                  setPtAvailMode={setPtAvailMode}
                  filenamePrefix={filenamePrefix}
                  setFilenamePrefix={setFilenamePrefix}
                  staffingDemandConfig={staffingDemandConfig}
                  setStaffingDemandConfig={setStaffingDemandConfig}
                  onOpenClearModal={() => setIsClearScheduleModalOpen(true)}
                  unconfirmedAvailsCount={affectedRecordsSummary.staleUnconfirmedAvails.length}
                  unlinkedSchedulesCount={affectedRecordsSummary.schedulesToRepair.length}
                  duplicateSchedulesCount={affectedRecordsSummary.duplicateSchedules.length}
                  orphanedEmployeeNames={affectedRecordsSummary.orphanedEmployeeNames}
                  activeEmployees={employees.filter(e => e.active !== false)}
                  onRepairAffectedRecords={handleRepairAffectedRecords}
                  onMergeOrphanEmployee={handleMergeOrphanEmployee}
                  onCleanOrphanOrderEntry={handleCleanOrphanOrderEntry}
                />
              ) : (
                <>
                  {/* Export & Auto Schedule Toolbox Panel */}
                  <div className="glass-panel p-4 rounded-xl border border-[#DAC0A3]/50 flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-4 shadow-sm animate-fade-in bg-white/60 mb-6">
                    <div className="flex items-center gap-2 text-sm text-[#5D4037] font-bold">
                      <svg className="w-5 h-5 text-emerald-600 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6V4m0 2a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4m6 6v10m6-2a2 2 0 100-4m0 4a2 2 0 110-4m0 4v2m0-6V4" />
                      </svg>
                      <span>排班表工具箱與匯出</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={() => setIsRuleScheduleModalOpen(true)}
                        className="bg-[#2E7D32] hover:bg-[#1B5E20] text-white font-extrabold text-xs px-4 py-2.5 rounded-xl transition-all shadow-md hover:-translate-y-0.5 active:translate-y-0 flex items-center gap-1.5 cursor-pointer border border-[#2E7D32]/30 shrink-0"
                        title="依據 4 大營運規則（開早、收班、平日≤3人/假日≤4人、勞基法），純程式碼毫秒級自動排班"
                      >
                        <span className="text-sm">⚡</span> 程式規則自動排班
                      </button>

                      {/* Hidden: AI 智慧排班 (Gemini) button
                      <button
                        type="button"
                        onClick={() => setIsAutoScheduleModalOpen(true)}
                        className="bg-[#5D4037] hover:bg-[#3E2723] text-white font-extrabold text-xs px-4 py-2.5 rounded-xl transition-all shadow-md hover:-translate-y-0.5 active:translate-y-0 flex items-center gap-1.5 cursor-pointer border border-[#5D4037]/30 shrink-0"
                        title="透過 Google Gemini AI 智慧排班與自然語言推論"
                      >
                        <span className="text-sm">🤖</span> AI 智慧排班 (Gemini)
                      </button>
                      */}

                      <div className="w-px h-6 bg-[#DAC0A3]/40 hidden sm:block"></div>

                      <div className="flex items-center gap-2 text-xs md:text-sm text-[#6D4C41]">
                        <span>匯出區間：</span>
                        <input
                          type="date"
                          value={exportStartDate}
                          onChange={(e) => setExportStartDate(e.target.value)}
                          className="bg-white border border-[#DAC0A3]/50 rounded px-2.5 py-1.5 outline-none font-mono text-xs text-[#3E2723] focus:border-[#795548]"
                        />
                        <span>至</span>
                        <input
                          type="date"
                          value={exportEndDate}
                          onChange={(e) => setExportEndDate(e.target.value)}
                          className="bg-white border border-[#DAC0A3]/50 rounded px-2.5 py-1.5 outline-none font-mono text-xs text-[#3E2723] focus:border-[#795548]"
                        />
                      </div>
                      <label
                        className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-[#DAC0A3]/60 bg-white/80 hover:bg-white text-xs font-bold text-[#5D4037] cursor-pointer select-none transition-colors shadow-xs"
                        title="切換是否在匯出的 Excel 排班表中包含夥伴填寫的備註"
                      >
                        <input
                          type="checkbox"
                          checked={exportWorkerComments}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setExportWorkerComments(checked);
                            localStorage.setItem('scheduler_export_worker_comments', String(checked));
                          }}
                          className="sr-only"
                        />
                        <span
                          className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors ${exportWorkerComments ? 'bg-emerald-600' : 'bg-[#DAC0A3]/80'
                            }`}
                        >
                          <span
                            className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${exportWorkerComments ? 'translate-x-4' : 'translate-x-0.5'
                              }`}
                          />
                        </span>
                        <span>匯出夥伴備註</span>
                      </label>
                      <button
                        onClick={handleExportToExcel}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs px-4.5 py-2.5 rounded-xl transition-all shadow-md shadow-emerald-600/10 hover:shadow-emerald-600/20 hover:-translate-y-0.5 active:translate-y-0 flex items-center gap-1.5 cursor-pointer border border-emerald-600/30"
                        title="匯出指定日期範圍的排班表至 Excel"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                        匯出 Excel
                      </button>
                      <button
                        onClick={handleUploadToStorage}
                        disabled={isUploadingExcel}
                        className={`font-bold text-xs px-4.5 py-2.5 rounded-xl transition-all shadow-md flex items-center gap-1.5 cursor-pointer border ${isUploadingExcel
                          ? 'bg-amber-600/50 border-amber-600/20 text-white cursor-not-allowed'
                          : uploadExcelStatus === 'success'
                            ? 'bg-indigo-650 hover:bg-indigo-700 border-indigo-650/30 text-white shadow-indigo-600/15'
                            : 'bg-indigo-600 hover:bg-indigo-700 border-indigo-600/30 text-white hover:shadow-indigo-600/20 hover:-translate-y-0.5 active:translate-y-0'
                          }`}
                        title="備份目前日期範圍的排班表至您的 Google 雲端硬碟 (Google Drive)"
                      >
                        {isUploadingExcel ? (
                          <>
                            <svg className="animate-spin h-3.5 w-3.5 text-white" fill="none" viewBox="0 0 24 24">
                              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                            </svg>
                            備份中...
                          </>
                        ) : uploadExcelStatus === 'success' ? (
                          <>
                            <svg className="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                            </svg>
                            已備份 ☁️
                          </>
                        ) : (
                          <>
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 15a4 4 0 004 4h9a5 5 0 10-.1-9.999 5.002 5.002 0 10-9.78 2.096A4.001 4.001 0 003 15z" />
                            </svg>
                            備份至雲端硬碟
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  {managerViewMode === 'calendar' ? (
                    <ManagerCalendarView
                      monthGridDates={monthGridDates}
                      todayStr={formatDateString(new Date())}
                      selectedDateStr={selectedDateStr}
                      setSelectedDateStr={setSelectedDateStr}
                      currentMonthStart={currentMonthStart}
                      getSchedulesForDate={getSchedulesForDate}
                      getDateTotalHours={getDateTotalHours}
                      getAvailabilitiesForDate={getAvailabilitiesForDate}
                      getIsDayUnderstaffed={getIsDayUnderstaffed}
                      getDayStaffingRequirement={getDayStaffingRequirement}
                      getScheduleTheme={getScheduleTheme}
                      handleOpenAddModal={handleOpenAddModal}
                      handleOpenEditModal={handleOpenEditModal}
                    />
                  ) : (
                    <ManagerGridView
                      gridContainerRef={gridContainerRef}
                      gridDates={gridDates}
                      todayStr={formatDateString(new Date())}
                      selectedDateStr={selectedDateStr}
                      setSelectedDateStr={setSelectedDateStr}
                      allEmployees={allEmployees}
                      employees={employees}
                      schedules={schedules}
                      availabilities={availabilities}
                      markedEmptyCells={markedEmptyCells}
                      activeRole={activeRole}
                      setContextMenu={setContextMenu}
                      getDateTotalHours={getDateTotalHours}
                      getIsDayUnderstaffed={getIsDayUnderstaffed}
                      getDayStaffingRequirement={getDayStaffingRequirement}
                      getDayNote={getDayNote}
                      handleUpdateDayNote={handleUpdateDayNote}
                      handleMoveEmployeeUp={handleMoveEmployeeUp}
                      handleMoveEmployeeDown={handleMoveEmployeeDown}
                      getScheduleTheme={getScheduleTheme}
                      getManagerNote={getManagerNote}
                      handleOpenEditModal={handleOpenEditModal}
                      handleInstantAssign={handleInstantAssign}
                      setModalMode={setModalMode}
                      setEditingId={setEditingId}
                      setEmployeeName={setEmployeeName}
                      setWorkplace={setWorkplace}
                      setStartTime={setStartTime}
                      setEndTime={setEndTime}
                      setNotes={setNotes}
                      setSelectedDates={setSelectedDates}
                      setFormOriginalStartTime={setFormOriginalStartTime}
                      setFormOriginalEndTime={setFormOriginalEndTime}
                      setIsModalOpen={setIsModalOpen}
                      erpDays={erpDays}
                      operatingStartTime={operatingStartTime}
                      operatingEndTime={operatingEndTime}
                    />
                  )}

                  <ManagerSelectedDateDetail
                    selectedDateStr={selectedDateStr}
                    setSelectedDateStr={setSelectedDateStr}
                    schedules={schedules}
                    availabilities={availabilities}
                    employees={employees}
                    analysisHoursRange={analysisHoursRange}
                    getScheduleTheme={getScheduleTheme}
                    getManagerNote={getManagerNote}
                    handleOpenEditModal={handleOpenEditModal}
                    handleDelete={handleDelete}
                    handleInstantAssign={handleInstantAssign}
                    setModalMode={setModalMode}
                    setEditingId={setEditingId}
                    setEmployeeName={setEmployeeName}
                    setWorkplace={setWorkplace}
                    setStartTime={setStartTime}
                    setEndTime={setEndTime}
                    setNotes={setNotes}
                    setWorkerNotes={setWorkerNotes}
                    setSelectedDates={setSelectedDates}
                    setFormOriginalStartTime={setFormOriginalStartTime}
                    setFormOriginalEndTime={setFormOriginalEndTime}
                    setIsModalOpen={setIsModalOpen}
                    getStaffingTargetForHour={getStaffingTargetForHour}
                    updateStaffingTarget={updateStaffingTarget}
                  />
                </>
              )}
            </div>
          )
        )}
      </div>

      {/* Shared Modals */}
      <WorkerAvailModal
        isWorkerAvailModalOpen={isWorkerAvailModalOpen}
        setIsWorkerAvailModalOpen={setIsWorkerAvailModalOpen}
        availConfigs={availConfigs}
        workerName={workerName}
        timeSlots={timeSlots}
        availabilities={availabilities}
        handleSyncAllAvailConfigs={handleSyncAllAvailConfigs}
        updateAvailConfig={updateAvailConfig}
        removeAvailConfig={removeAvailConfig}
        handleWorkerAvailModalSubmit={handleWorkerAvailModalSubmit}
        ptAvailMode={ptAvailMode}
      />

      <FTAssignModal
        isFTAssignModalOpen={isFTAssignModalOpen}
        pendingAssignAvail={pendingAssignAvail}
        shiftPresets={shiftPresets}
        timeSlots={timeSlots}
        onClose={() => {
          setIsFTAssignModalOpen(false);
          setPendingAssignAvail(null);
        }}
        onExecuteFTAssign={executeFTAssign}
      />

      <RuleScheduleModal
        isOpen={isRuleScheduleModalOpen}
        onClose={() => setIsRuleScheduleModalOpen(false)}
        currentMonthStart={currentMonthStart}
        availabilities={availabilities}
        schedules={schedules}
        employees={employees}
        staffingTargets={staffingTargets}
        analysisHoursRange={analysisHoursRange}
        shiftPresets={shiftPresets}
        operatingStartTime={operatingStartTime}
        operatingEndTime={operatingEndTime}
        staffingDemandConfig={staffingDemandConfig}
        onExecuteBatchAutoSchedule={handleBatchApplyAutoSchedules}
      />

      <AutoScheduleModal
        isOpen={isAutoScheduleModalOpen}
        onClose={() => setIsAutoScheduleModalOpen(false)}
        currentMonthStart={currentMonthStart}
        availabilities={availabilities}
        schedules={schedules}
        employees={employees}
        staffingTargets={staffingTargets}
        analysisHoursRange={analysisHoursRange}
        shiftPresets={shiftPresets}
        operatingStartTime={operatingStartTime}
        operatingEndTime={operatingEndTime}
        staffingDemandConfig={staffingDemandConfig}
        onExecuteBatchAutoSchedule={handleBatchApplyAutoSchedules}
      />

      <ClearScheduleModal
        isOpen={isClearScheduleModalOpen}
        onClose={() => setIsClearScheduleModalOpen(false)}
        currentMonthStart={currentMonthStart}
      />

      <ShiftModal
        isOpen={isModalOpen}
        mode={modalMode}
        editingId={editingId}
        employeeName={employeeName}
        setEmployeeName={setEmployeeName}
        workplace={workplace}
        setWorkplace={setWorkplace}
        startTime={startTime}
        setStartTime={setStartTime}
        endTime={endTime}
        setEndTime={setEndTime}
        notes={notes}
        setNotes={setNotes}
        workerNotes={workerNotes}
        setWorkerNotes={setWorkerNotes}
        registerTime={registerTime}
        selectedDates={selectedDates}
        setSelectedDates={setSelectedDates}
        singleDate={singleDate}
        setSingleDate={setSingleDate}
        pickerDates={pickerDates}
        timeSlots={timeSlots}
        shiftPresets={shiftPresets}
        employees={employees}
        schedules={schedules}
        availabilities={availabilities}
        currentMonthStart={currentMonthStart}
        onClose={() => setIsModalOpen(false)}
        onSubmit={handleSubmit}
        onDelete={handleDelete}
        handleEmployeeNameChange={handleEmployeeNameChange}
        getAvailabilitiesForDate={getAvailabilitiesForDate}
        toggleDateSelection={toggleDateSelection}
        handleSelectAllDays={handleSelectAllDays}
        handleSelectMonWedFri={handleSelectMonWedFri}
        handleSelectTueThu={handleSelectTueThu}
        handleClearAllSelected={handleClearAllSelected}
        setFormOriginalStartTime={setFormOriginalStartTime}
        setFormOriginalEndTime={setFormOriginalEndTime}
        isSubmitting={isShiftSubmitting}
      />

      <EmployeeModal
        isOpen={isEmployeeModalOpen}
        mode={employeeFormMode}
        empName={empName}
        setEmpName={setEmpName}
        empPhone={empPhone}
        setEmpPhone={setEmpPhone}
        empStatus={empStatus}
        setEmpStatus={setEmpStatus}
        empActive={empActive}
        setEmpActive={setEmpActive}
        empIsNewcomer={empIsNewcomer}
        setEmpIsNewcomer={setEmpIsNewcomer}
        empIsOverseasStudent={empIsOverseasStudent}
        setEmpIsOverseasStudent={setEmpIsOverseasStudent}
        empIsSpecialPartner={empIsSpecialPartner}
        setEmpIsSpecialPartner={setEmpIsSpecialPartner}
        empTrainingPos={empTrainingPos}
        setEmpTrainingPos={setEmpTrainingPos}
        empTrainedPoss={empTrainedPoss}
        setEmpTrainedPoss={setEmpTrainedPoss}
        empCertificates={empCertificates}
        setEmpCertificates={setEmpCertificates}
        onClose={() => setIsEmployeeModalOpen(false)}
        onSubmit={handleEmployeeSubmit}
        handleTagClick={handleTagClick}
        handleDragStart={handleDragStart}
        handleDropToAvailable={handleDropToAvailable}
        handleDropToTraining={handleDropToTraining}
        handleDropToTrained={handleDropToTrained}
        isSubmitting={isEmployeeSubmitting}
      />

      <ContextMenu
        contextMenu={contextMenu}
        markedEmptyCells={markedEmptyCells}
        onClose={() => setContextMenu(null)}
        onToggleMarkBlue={handleToggleMarkBlue}
        onToggleMarkEmptyCellBlue={handleToggleMarkEmptyCellBlue}
        hasCellIssue={contextMenuHasCellIssue}
        onRepairSingleSchedule={handleRepairSingleSchedule}
      />
    </div>
  );
}

export default App;
