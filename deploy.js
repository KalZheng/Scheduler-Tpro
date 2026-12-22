// deploy.js
// Incrementally uploads the Vite build output (dist/) to InfinityFree via FTP.
// Runs automatically after `npm run build` via the "postbuild" npm script.
//
// Strategy:
// 1. Because Vite hashes asset filenames (e.g. vendor-excel-XXXX.js), upload ONLY
//    new or size-mismatched files directly into /assets/ — unchanged vendor chunks
//    (~1.4 MB) are skipped, leaving the live site completely untouched.
// 2. Atomically swap index.html once all new assets are on the server.
// 3. Delete old unused hashed files from /assets/ after index.html is live.
// 4. Each FTP step auto-reconnects on InfinityFree 421 / socket timeouts.

import { Client } from "basic-ftp";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config({ path: ".env.local" });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_DIST_DIR = path.join(__dirname, "dist");

// Specific upload mapping: local path -> remote path
// index.html goes to the htdocs root, assets go into a subfolder.
const REMOTE_ROOT = process.env.FTP_REMOTE_ROOT || "/htdocs";
const REMOTE_APP_DIR = process.env.FTP_REMOTE_APP_DIR || "Scheduler-Tpro";

const FTP_TIMEOUT_MS = 120_000;
const MAX_STEP_ATTEMPTS = 4;
const RETRY_DELAY_MS = 3_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function validatePreflight() {
    const missing = ["FTP_HOST", "FTP_USER", "FTP_PASSWORD"].filter((k) => !process.env[k]);
    if (missing.length > 0) {
        throw new Error(`Missing required FTP environment variables in .env.local: ${missing.join(", ")}`);
    }
    if (!fs.existsSync(path.join(LOCAL_DIST_DIR, "index.html"))) {
        throw new Error(`Build output not found at ${LOCAL_DIST_DIR}. Run vite build first.`);
    }
}

async function createConnectedClient() {
    const client = new Client(FTP_TIMEOUT_MS);
    client.ftp.verbose = false; // set to true for detailed logs while debugging
    await client.access({
        host: process.env.FTP_HOST,
        user: process.env.FTP_USER,
        password: process.env.FTP_PASSWORD,
        secure: false, // InfinityFree typically uses plain FTP, not FTPS
    });
    return client;
}

async function deploy() {
    validatePreflight();

    const remoteAppDir = `${REMOTE_ROOT}/${REMOTE_APP_DIR}`;
    const remoteAssetsDir = `${remoteAppDir}/assets`;
    const tempIndexName = "index.html.new";

    let client = null;

    const ensureConnected = async () => {
        if (!client || client.closed) {
            client = await createConnectedClient();
        }
        return client;
    };

    const resetConnection = () => {
        if (client) {
            try {
                client.close();
            } catch {
                // ignore
            }
            client = null;
        }
    };

    const runStep = async (label, fn) => {
        let lastErr = null;
        for (let attempt = 1; attempt <= MAX_STEP_ATTEMPTS; attempt++) {
            try {
                const c = await ensureConnected();
                return await fn(c, attempt);
            } catch (err) {
                lastErr = err;
                resetConnection();
                if (attempt < MAX_STEP_ATTEMPTS) {
                    console.warn(
                        `   ⚠️ ${label} failed (${err.message}). Reconnecting in ${RETRY_DELAY_MS / 1000}s (attempt ${attempt + 1}/${MAX_STEP_ATTEMPTS})...`
                    );
                    await sleep(RETRY_DELAY_MS);
                }
            }
        }
        throw new Error(`${label} failed after ${MAX_STEP_ATTEMPTS} attempts: ${lastErr?.message}`);
    };

    try {
        console.log(
            `🔌 Connecting to InfinityFree via FTP (${process.env.FTP_HOST} -> ${remoteAppDir}, Firebase: ${process.env.VITE_FIREBASE_PROJECT_ID || "n/a"})...`
        );
        await runStep("Initial FTP connect", async () => { });

        // --- UPLOAD PHASE (live site remains untouched because new assets have new hashes) ---

        // 1. Upload .htaccess if present
        const htaccessPath = path.join(LOCAL_DIST_DIR, ".htaccess");
        if (fs.existsSync(htaccessPath)) {
            console.log("⚙️ Uploading .htaccess to remote root...");
            await runStep("Upload .htaccess", async (c) => {
                await c.cd(REMOTE_ROOT);
                await c.uploadFrom(htaccessPath, ".htaccess");
            });
        }

        // 2. Inspect existing remote assets/ so unchanged hashed files can be skipped
        console.log(`📁 Checking ${remoteAssetsDir} for unchanged assets...`);
        const localAssetsDir = path.join(LOCAL_DIST_DIR, "assets");
        const localAssetFiles = fs
            .readdirSync(localAssetsDir)
            .filter((name) => fs.statSync(path.join(localAssetsDir, name)).isFile());
        const expectedSet = new Set(localAssetFiles);

        const { remoteSizes, staleFiles } = await runStep("Inspect remote assets/", async (c) => {
            await c.ensureDir(remoteAssetsDir);
            const list = await c.list(remoteAssetsDir);
            const sizes = new Map();
            const stale = [];
            for (const item of list) {
                if (item.name === "." || item.name === "..") continue;
                if (item.isFile) {
                    if (expectedSet.has(item.name)) {
                        sizes.set(item.name, item.size);
                    } else {
                        stale.push(item.name);
                    }
                }
            }
            return { remoteSizes: sizes, staleFiles: stale };
        });

        let uploadedCount = 0;
        let skippedCount = 0;
        let uploadedBytes = 0;
        let skippedBytes = 0;

        for (const file of localAssetFiles) {
            const localFile = path.join(localAssetsDir, file);
            const localSize = fs.statSync(localFile).size;
            const sizeKb = (localSize / 1024).toFixed(1);

            if (remoteSizes.get(file) === localSize) {
                console.log(`   ⏭️ ${file} (${sizeKb} kB, unchanged — skipped)`);
                skippedCount++;
                skippedBytes += localSize;
                continue;
            }

            console.log(`   ⬆️ ${file} (${sizeKb} kB)`);
            await runStep(`Upload ${file}`, async (c) => {
                await c.cd(remoteAssetsDir);
                await c.uploadFrom(localFile, file);
            });
            uploadedCount++;
            uploadedBytes += localSize;
        }

        console.log(
            `📊 Assets summary: uploaded ${uploadedCount} (${(uploadedBytes / 1024).toFixed(1)} kB), skipped ${skippedCount} (${(skippedBytes / 1024).toFixed(1)} kB)`
        );

        // 3. Upload index.html to a temp file and verify its remote byte size before swapping
        const localIndexPath = path.join(LOCAL_DIST_DIR, "index.html");
        const localIndexSize = fs.statSync(localIndexPath).size;
        if (localIndexSize === 0) {
            throw new Error("Local dist/index.html is empty (0 bytes); aborting deploy.");
        }

        console.log(`📄 Uploading index.html to a temp file (${localIndexSize} bytes)...`);
        await runStep("Upload & verify index.html.new", async (c) => {
            await c.cd(REMOTE_ROOT);
            await c.uploadFrom(localIndexPath, tempIndexName);
            const list = await c.list(REMOTE_ROOT);
            const uploaded = list.find((item) => item.name === tempIndexName);
            if (!uploaded || uploaded.size !== localIndexSize) {
                throw new Error(
                    `Uploaded ${tempIndexName} size mismatch (remote: ${uploaded?.size ?? "missing"}, local: ${localIndexSize})`
                );
            }
        });

        // --- SWAP PHASE (fast — switches live traffic to the new hashed assets) ---

        console.log("🔁 Swapping in new index.html...");
        await runStep("Swap index.html", async (c, attempt) => {
            await c.cd(REMOTE_ROOT);
            const list = await c.list(REMOTE_ROOT);
            const byName = new Map(list.map((item) => [item.name, item]));
            const newFile = byName.get(tempIndexName);
            const liveFile = byName.get("index.html");

            if (!newFile) {
                if (attempt > 1 && liveFile && liveFile.size === localIndexSize) {
                    // Already swapped before a disconnect on the previous attempt
                    return;
                }
                throw new Error(`${tempIndexName} not found in ${REMOTE_ROOT}; cannot swap.`);
            }

            if (newFile.size !== localIndexSize) {
                throw new Error(
                    `Refusing to swap ${tempIndexName}: remote size ${newFile.size} !== local size ${localIndexSize}`
                );
            }

            if (byName.has("index.html.old")) {
                await c.remove("index.html.old");
            }
            if (liveFile) {
                await c.rename("index.html", "index.html.old");
            }
            await c.rename(tempIndexName, "index.html");
            await c.remove("index.html.old").catch(() => {});
        });

        // --- CLEANUP PHASE (non-fatal — remove old unused hashed assets) ---

        if (staleFiles.length > 0) {
            console.log(`🧹 Cleaning up ${staleFiles.length} old asset file(s)...`);
            for (const oldFile of staleFiles) {
                await runStep(`Remove old asset ${oldFile}`, async (c) => {
                    await c.cd(remoteAssetsDir);
                    await c.remove(oldFile);
                }).catch((err) => {
                    console.warn(`   ⚠️ Non-fatal cleanup warning (${oldFile}): ${err.message}`);
                });
            }
        }

        console.log("✅ Deploy complete!");
    } catch (err) {
        console.error("❌ Deploy failed:", err.message);
        console.error(
            "   Live index.html was left untouched (or only partially swapped — check manually if this happened during the swap phase)."
        );
        process.exitCode = 1;
    } finally {
        resetConnection();
    }
}

deploy();
