import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import fs from 'fs'
import path from 'path'

// Custom plugin to handle local database file read/write partitioned by month
function localDbPlugin() {
  const dataDir = path.resolve(__dirname, 'data');
  const legacyPath = path.resolve(dataDir, 'db.json');

  // Migrate legacy data/db.json to monthly data/db-YYYY-MM.json & data/db-global.json
  const migrateLegacyDb = () => {
    if (fs.existsSync(legacyPath)) {
      try {
        console.log("Migrating legacy db.json to monthly partition files...");
        const raw = fs.readFileSync(legacyPath, 'utf-8');
        const legacyData = JSON.parse(raw);

        // Group schedules by month
        const schedulesByMonth: Record<string, any[]> = {};
        (legacyData.schedules || []).forEach((s: any) => {
          const m = s.date ? s.date.substring(0, 7) : 'global';
          if (!schedulesByMonth[m]) schedulesByMonth[m] = [];
          schedulesByMonth[m].push(s);
        });

        // Group availabilities by month
        const availsByMonth: Record<string, any[]> = {};
        (legacyData.availabilities || []).forEach((a: any) => {
          const m = a.date ? a.date.substring(0, 7) : 'global';
          if (!availsByMonth[m]) availsByMonth[m] = [];
          availsByMonth[m].push(a);
        });

        // Group staffing targets
        const globalTargets: any[] = [];
        const targetsByMonth: Record<string, any[]> = {};
        (legacyData.staffingTargets || []).forEach((t: any) => {
          if (t.date) {
            const m = t.date.substring(0, 7);
            if (!targetsByMonth[m]) targetsByMonth[m] = [];
            targetsByMonth[m].push(t);
          } else {
            globalTargets.push(t);
          }
        });

        // Get all unique months
        const allMonths = new Set([
          ...Object.keys(schedulesByMonth),
          ...Object.keys(availsByMonth),
          ...Object.keys(targetsByMonth)
        ]);

        // Write each month's file
        allMonths.forEach(m => {
          if (m === 'global' || !/^\d{4}-\d{2}$/.test(m)) return;
          const monthPath = path.resolve(dataDir, `db-${m}.json`);
          const monthData = {
            schedules: schedulesByMonth[m] || [],
            availabilities: availsByMonth[m] || [],
            staffingTargets: targetsByMonth[m] || []
          };
          fs.writeFileSync(monthPath, JSON.stringify(monthData, null, 2), 'utf-8');
        });

        // Write global targets
        const globalPath = path.resolve(dataDir, 'db-global.json');
        fs.writeFileSync(globalPath, JSON.stringify({ staffingTargets: globalTargets }, null, 2), 'utf-8');

        // Backup legacy file
        const backupPath = path.resolve(dataDir, 'db-backup.json');
        fs.renameSync(legacyPath, backupPath);
        console.log("Migration to monthly partitions completed successfully!");
      } catch (e) {
        console.error("Migration to monthly partitions failed:", e);
      }
    }
  };

  return {
    name: 'local-db-plugin',
    configureServer(server: any) {
      // Ensure data directory exists
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      // Proactively run migration
      migrateLegacyDb();

      // Proactively migrate employees from db-global.json to db-employees.json
      const globalPath = path.resolve(dataDir, 'db-global.json');
      const employeesPath = path.resolve(dataDir, 'db-employees.json');
      if (fs.existsSync(globalPath) && !fs.existsSync(employeesPath)) {
        try {
          console.log("[localDbPlugin] Checking for employees data in db-global.json to migrate...");
          const globalRaw = fs.readFileSync(globalPath, 'utf-8');
          const globalData = JSON.parse(globalRaw);
          if (globalData.employees) {
            fs.writeFileSync(employeesPath, JSON.stringify({ employees: globalData.employees }, null, 2), 'utf-8');
            delete globalData.employees;
            fs.writeFileSync(globalPath, JSON.stringify(globalData, null, 2), 'utf-8');
            console.log("[localDbPlugin] Successfully migrated employees to db-employees.json");
          }
        } catch (e) {
          console.error("[localDbPlugin] Migration of employees failed:", e);
        }
      }

      server.middlewares.use((req: any, res: any, next: any) => {
        console.log(`[localDbPlugin] Incoming: ${req.method} ${req.url}`);
        if (req.url && req.url.startsWith('/api/db')) {
          const urlObj = new URL(req.url, 'http://localhost');
          const month = urlObj.searchParams.get('month') || new Date().toISOString().substring(0, 7);

          if (!/^\d{4}-\d{2}$/.test(month)) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Invalid month format, expected YYYY-MM' }));
            return;
          }

          if (req.method === 'GET') {
            try {
              const monthPath = path.resolve(dataDir, `db-${month}.json`);
              let monthData = { schedules: [], availabilities: [], staffingTargets: [] };
              if (fs.existsSync(monthPath)) {
                monthData = JSON.parse(fs.readFileSync(monthPath, 'utf-8'));
              }

              const globalPath = path.resolve(dataDir, 'db-global.json');
              let globalTargets = [];
              let deadlineDay = 20;
              let startDay = 15;
              let operatingStartTime = '06:30';
              let operatingEndTime = '20:00';
              let shiftMorningStart = '06:30';
              let shiftMorningEnd = '15:30';
              let shiftEveningStart = '08:30';
              let shiftEveningEnd = '17:30';
              let shiftPresets = [
                { name: '早班', startTime: '06:30', endTime: '15:30' },
                { name: '晚班', startTime: '08:30', endTime: '17:30' }
              ];
              let employeeOrder = [];
              let monthlyRevenues = {};
              let filenamePrefix = '';
              let revenueStaffRules = {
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
              if (fs.existsSync(globalPath)) {
                const globalData = JSON.parse(fs.readFileSync(globalPath, 'utf-8'));
                globalTargets = globalData.staffingTargets || [];
                if (globalData.deadlineDay !== undefined) {
                  deadlineDay = globalData.deadlineDay;
                }
                if (globalData.startDay !== undefined) {
                  startDay = globalData.startDay;
                }
                if (globalData.operatingStartTime !== undefined) {
                  operatingStartTime = globalData.operatingStartTime;
                }
                if (globalData.operatingEndTime !== undefined) {
                  operatingEndTime = globalData.operatingEndTime;
                }
                if (globalData.shiftMorningStart !== undefined) {
                  shiftMorningStart = globalData.shiftMorningStart;
                }
                if (globalData.shiftMorningEnd !== undefined) {
                  shiftMorningEnd = globalData.shiftMorningEnd;
                }
                if (globalData.shiftEveningStart !== undefined) {
                  shiftEveningStart = globalData.shiftEveningStart;
                }
                if (globalData.shiftEveningEnd !== undefined) {
                  shiftEveningEnd = globalData.shiftEveningEnd;
                }
                if (globalData.shiftPresets !== undefined) {
                  shiftPresets = globalData.shiftPresets;
                }
                if (globalData.employeeOrder !== undefined) {
                  employeeOrder = globalData.employeeOrder;
                }
                if (globalData.monthlyRevenues !== undefined) {
                  monthlyRevenues = globalData.monthlyRevenues;
                }
                if (globalData.revenueStaffRules !== undefined) {
                  revenueStaffRules = globalData.revenueStaffRules;
                }
                if (globalData.filenamePrefix !== undefined) {
                  filenamePrefix = globalData.filenamePrefix;
                }
                var allowMonthSwitch = globalData.allowMonthSwitch !== undefined ? globalData.allowMonthSwitch : false;
                var operatingStartTimeWeekend = globalData.operatingStartTimeWeekend || '06:30';
                var operatingEndTimeWeekend = globalData.operatingEndTimeWeekend || '18:30';
                var openingStaffCount = globalData.openingStaffCount !== undefined ? globalData.openingStaffCount : 2;
                var closingStaffCount = globalData.closingStaffCount !== undefined ? globalData.closingStaffCount : 2;
                var peakStartTime = globalData.peakStartTime || '11:30';
                var peakEndTime = globalData.peakEndTime || '13:30';
                var weekdayMaxStaff = globalData.weekdayMaxStaff !== undefined ? globalData.weekdayMaxStaff : 3;
                var weekendMaxStaff = globalData.weekendMaxStaff !== undefined ? globalData.weekendMaxStaff : 4;
              } else {
                // Initialize default staffing targets if global doesn't exist
                globalTargets = Array.from({ length: 14 }, (_, i) => ({
                  id: `hour-${i + 6}`,
                  hour: i + 6,
                  targetCount: 2
                }));
                fs.writeFileSync(globalPath, JSON.stringify({ staffingTargets: globalTargets, deadlineDay, startDay, operatingStartTime, operatingEndTime, shiftMorningStart, shiftMorningEnd, shiftEveningStart, shiftEveningEnd, shiftPresets, monthlyRevenues, revenueStaffRules }, null, 2), 'utf-8');
              }

              const employeesPath = path.resolve(dataDir, 'db-employees.json');
              let globalEmployees = [];
              if (fs.existsSync(employeesPath)) {
                const employeesData = JSON.parse(fs.readFileSync(employeesPath, 'utf-8'));
                globalEmployees = employeesData.employees || [];
              } else {
                fs.writeFileSync(employeesPath, JSON.stringify({ employees: [] }, null, 2), 'utf-8');
              }

              // Merge staffingTargets
              const mergedTargets = [
                ...globalTargets,
                ...(monthData.staffingTargets || [])
              ];

              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({
                schedules: monthData.schedules || [],
                availabilities: monthData.availabilities || [],
                staffingTargets: mergedTargets,
                employees: globalEmployees,
                deadlineDay: deadlineDay,
                startDay: startDay,
                allowMonthSwitch: allowMonthSwitch,
                operatingStartTime: operatingStartTime,
                operatingEndTime: operatingEndTime,
                operatingStartTimeWeekend: operatingStartTimeWeekend,
                operatingEndTimeWeekend: operatingEndTimeWeekend,
                openingStaffCount: openingStaffCount,
                closingStaffCount: closingStaffCount,
                peakStartTime: peakStartTime,
                peakEndTime: peakEndTime,
                weekdayMaxStaff: weekdayMaxStaff,
                weekendMaxStaff: weekendMaxStaff,
                shiftMorningStart: shiftMorningStart,
                shiftMorningEnd: shiftMorningEnd,
                shiftEveningStart: shiftEveningStart,
                shiftEveningEnd: shiftEveningEnd,
                shiftPresets: shiftPresets,
                employeeOrder: employeeOrder,
                monthlyRevenues: monthlyRevenues,
                revenueStaffRules: revenueStaffRules,
                filenamePrefix: filenamePrefix
              }));
            } catch (error) {
              res.statusCode = 500;
              res.end(JSON.stringify({ error: 'Failed to read database files' }));
            }
            return;
          }

          if (req.method === 'POST') {
            let body = '';
            req.on('data', (chunk: any) => {
              body += chunk;
            });
            req.on('end', () => {
              try {
                const parsed = JSON.parse(body);

                // Separate targets: global (no date) vs month-specific (with date matching YYYY-MM)
                const monthTargets: any[] = [];
                const globalTargets: any[] = [];

                (parsed.staffingTargets || []).forEach((t: any) => {
                  if (t.date) {
                    if (t.date.startsWith(month)) {
                      monthTargets.push(t);
                    } else {
                      // Keep it in case there are targets for other months (shouldn't happen in single month payload, but for safety)
                      monthTargets.push(t);
                    }
                  } else {
                    globalTargets.push(t);
                  }
                });

                // Write month file
                const monthPath = path.resolve(dataDir, `db-${month}.json`);
                const monthData = {
                  schedules: parsed.schedules || [],
                  availabilities: parsed.availabilities || [],
                  staffingTargets: monthTargets
                };

                fs.writeFileSync(monthPath, JSON.stringify(monthData, null, 2), 'utf-8');

                // Write global file
                const globalPath = path.resolve(dataDir, 'db-global.json');
                fs.writeFileSync(globalPath, JSON.stringify({
                  staffingTargets: globalTargets,
                  deadlineDay: parsed.deadlineDay !== undefined ? parsed.deadlineDay : 20,
                  startDay: parsed.startDay !== undefined ? parsed.startDay : 15,
                  allowMonthSwitch: parsed.allowMonthSwitch !== undefined ? parsed.allowMonthSwitch : false,
                  operatingStartTime: parsed.operatingStartTime !== undefined ? parsed.operatingStartTime : '06:30',
                  operatingEndTime: parsed.operatingEndTime !== undefined ? parsed.operatingEndTime : '18:00',
                  operatingStartTimeWeekend: parsed.operatingStartTimeWeekend !== undefined ? parsed.operatingStartTimeWeekend : '06:30',
                  operatingEndTimeWeekend: parsed.operatingEndTimeWeekend !== undefined ? parsed.operatingEndTimeWeekend : '18:30',
                  openingStaffCount: parsed.openingStaffCount !== undefined ? parsed.openingStaffCount : 2,
                  closingStaffCount: parsed.closingStaffCount !== undefined ? parsed.closingStaffCount : 2,
                  peakStartTime: parsed.peakStartTime !== undefined ? parsed.peakStartTime : '11:30',
                  peakEndTime: parsed.peakEndTime !== undefined ? parsed.peakEndTime : '13:30',
                  weekdayMaxStaff: parsed.weekdayMaxStaff !== undefined ? parsed.weekdayMaxStaff : 3,
                  weekendMaxStaff: parsed.weekendMaxStaff !== undefined ? parsed.weekendMaxStaff : 4,
                  shiftMorningStart: parsed.shiftMorningStart !== undefined ? parsed.shiftMorningStart : '06:30',
                  shiftMorningEnd: parsed.shiftMorningEnd !== undefined ? parsed.shiftMorningEnd : '15:30',
                  shiftEveningStart: parsed.shiftEveningStart !== undefined ? parsed.shiftEveningStart : '08:30',
                  shiftEveningEnd: parsed.shiftEveningEnd !== undefined ? parsed.shiftEveningEnd : '17:30',
                  shiftPresets: parsed.shiftPresets !== undefined ? parsed.shiftPresets : [],
                  employeeOrder: parsed.employeeOrder !== undefined ? parsed.employeeOrder : [],
                  monthlyRevenues: parsed.monthlyRevenues !== undefined ? parsed.monthlyRevenues : {},
                  filenamePrefix: parsed.filenamePrefix !== undefined ? parsed.filenamePrefix : '',
                  revenueStaffRules: parsed.revenueStaffRules !== undefined ? parsed.revenueStaffRules : {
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
                }, null, 2), 'utf-8');

                // Write employees file
                const employeesPath = path.resolve(dataDir, 'db-employees.json');
                fs.writeFileSync(employeesPath, JSON.stringify({
                  employees: parsed.employees || []
                }, null, 2), 'utf-8');

                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 200;
                res.end(JSON.stringify({ success: true }));
              } catch (error) {
                res.statusCode = 500;
                res.end(JSON.stringify({ error: 'Failed to write database files' }));
              }
            });
            return;
          }
        }

        next();
      });
    }
  };
}

// https://vite.dev/config/
export default defineConfig({
  // Base path for GitHub Pages: https://kalzheng.github.io/Scheduler-Tpro/
  base: '/Scheduler-Tpro/',
  plugins: [react(), tailwindcss(), localDbPlugin()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-firebase', test: /node_modules[\\/](firebase|@firebase)[\\/]/, priority: 25 },
            { name: 'vendor-excel', test: /node_modules[\\/](xlsx-js-style|xlsx|jszip)[\\/]/, priority: 20 }
          ]
        }
      }
    }
  },
  server: {
    host: '127.0.0.1',
    port: 8080,
    watch: {
      ignored: ['**/data/**']
    }
  }
})
