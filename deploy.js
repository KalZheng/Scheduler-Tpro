// deploy.js
// Uploads the Vite build output (dist/) to InfinityFree via FTP.
// Runs automatically after `npm run build` via the "postbuild" npm script.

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

const FTP_TIMEOUT_MS = 120_000; // 120s (InfinityFree throttles data sockets)
const MAX_DEPLOY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function pathExists(client, parentDir, name) {
    try {
        const list = await client.list(parentDir);
        return list.some((item) => item.name === name);
    } catch {
        return false;
    }
}

function validatePreflight() {
    const missing = ["FTP_HOST", "FTP_USER", "FTP_PASSWORD"].filter((k) => !process.env[k]);
    if (missing.length > 0) {
        throw new Error(`Missing required FTP environment variables in .env.local: ${missing.join(", ")}`);
    }
    if (!fs.existsSync(path.join(LOCAL_DIST_DIR, "index.html"))) {
        throw new Error(`Build output not found at ${LOCAL_DIST_DIR}. Run vite build first.`);
    }
}

async function deployOnce() {
    const client = new Client(FTP_TIMEOUT_MS);
    client.ftp.verbose = false; // set to true for detailed logs while debugging

    const remoteAppDir = `${REMOTE_ROOT}/${REMOTE_APP_DIR}`;
    const tempAssetsDir = `${remoteAppDir}/assets_new`;
    const backupAssetsDir = `${remoteAppDir}/assets_old`;
    const tempIndexName = "index.html.new";

    try {
        console.log(
            `🔌 Connecting to InfinityFree via FTP (${process.env.FTP_HOST} -> ${remoteAppDir}, Firebase: ${process.env.VITE_FIREBASE_PROJECT_ID || "n/a"})...`
        );
        await client.access({
            host: process.env.FTP_HOST,
            user: process.env.FTP_USER,
            password: process.env.FTP_PASSWORD,
            secure: false, // InfinityFree typically uses plain FTP, not FTPS
        });

        // --- UPLOAD PHASE (doesn't touch anything live yet) ---

        // Upload .htaccess if present
        const htaccessPath = path.join(LOCAL_DIST_DIR, ".htaccess");
        if (fs.existsSync(htaccessPath)) {
            console.log("⚙️ Uploading .htaccess to remote root...");
            await client.cd(REMOTE_ROOT);
            await client.uploadFrom(htaccessPath, ".htaccess");
        }

        // Upload static root files (e.g. favicon.svg, icons.svg) into remoteAppDir
        await client.ensureDir(remoteAppDir);
        const rootStaticFiles = fs
            .readdirSync(LOCAL_DIST_DIR)
            .filter((name) => {
                if (name === "index.html" || name === ".htaccess" || name === "assets") return false;
                return fs.statSync(path.join(LOCAL_DIST_DIR, name)).isFile();
            });
        for (const file of rootStaticFiles) {
            await client.cd(remoteAppDir);
            await client.uploadFrom(path.join(LOCAL_DIST_DIR, file), file);
        }

        console.log("📄 Uploading index.html to a temp file...");
        await client.cd(REMOTE_ROOT);
        await client.uploadFrom(
            path.join(LOCAL_DIST_DIR, "index.html"),
            tempIndexName
        );

        console.log(`📁 Uploading assets/ -> ${tempAssetsDir} (temp)...`);
        // Clean up any leftover temp dir from a previous failed run
        if (await pathExists(client, remoteAppDir, "assets_new")) {
            await client.removeDir(tempAssetsDir);
        }
        await client.ensureDir(tempAssetsDir);

        const localAssetsDir = path.join(LOCAL_DIST_DIR, "assets");
        const assetFiles = fs.readdirSync(localAssetsDir).filter((name) =>
            fs.statSync(path.join(localAssetsDir, name)).isFile()
        );
        for (const file of assetFiles) {
            const localFile = path.join(localAssetsDir, file);
            const sizeKb = (fs.statSync(localFile).size / 1024).toFixed(1);
            console.log(`   ⬆️ ${file} (${sizeKb} kB)`);
            await client.cd(tempAssetsDir);
            await client.uploadFrom(localFile, file);
        }

        // --- SWAP PHASE (fast — this is the only part that touches the live site) ---

        console.log("🔁 Swapping in new files...");

        // Swap assets folder BEFORE index.html so new index.html never points to missing CSS/JS
        await client.cd(remoteAppDir);
        const hadOldAssets = await pathExists(client, remoteAppDir, "assets");
        if (hadOldAssets) {
            if (await pathExists(client, remoteAppDir, "assets_old")) {
                await client.removeDir(backupAssetsDir);
            }
            await client.rename("assets", "assets_old");
        }
        await client.rename("assets_new", "assets");

        // Swap index.html
        await client.cd(REMOTE_ROOT);
        await client.rename("index.html", "index.html.old").catch(() => {});
        await client.rename(tempIndexName, "index.html");
        await client.remove("index.html.old").catch(() => {});

        // Clean up old assets after live swap is complete
        if (hadOldAssets) {
            await client.removeDir(backupAssetsDir).catch(() => {});
        }

        console.log("✅ Deploy complete!");
    } finally {
        client.close();
    }
}

async function deploy() {
    validatePreflight();

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_DEPLOY_ATTEMPTS; attempt++) {
        try {
            if (attempt > 1) {
                console.log(`🔄 Retry attempt ${attempt}/${MAX_DEPLOY_ATTEMPTS}...`);
            }
            await deployOnce();
            return;
        } catch (err) {
            lastError = err;
            console.error(`❌ Deploy attempt ${attempt}/${MAX_DEPLOY_ATTEMPTS} failed:`, err.message);
            if (attempt < MAX_DEPLOY_ATTEMPTS) {
                console.log(`⏳ Waiting ${RETRY_DELAY_MS / 1000}s before retrying...`);
                await sleep(RETRY_DELAY_MS);
            }
        }
    }

    console.error("❌ Deploy failed after all retry attempts:", lastError?.message);
    console.error(
        "   Live site was left untouched (or only partially swapped — check manually if this happened during the swap phase)."
    );
    process.exitCode = 1;
}

deploy();
