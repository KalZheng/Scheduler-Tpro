#!/usr/bin/env bash
set -euo pipefail

# Optional target: all (default), puli, or jinan
TARGET="${1:-all}"

# Ensure git committer identity is present
export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-Kal Zheng}"
export GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-kalsing456@gmail.com}"
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-Kal Zheng}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-kalsing456@gmail.com}"

# Trap any unexpected error and print a clear recovery message
trap 'handle_error $? $LINENO' ERR

handle_error() {
  local exit_code=$1
  local line_no=$2
  echo ""
  echo "❌ ========================================================"
  echo "❌ DEPLOYMENT STOPPED DUE TO AN ERROR (Exit Code: $exit_code, Line: $line_no)"
  echo "❌ ========================================================"
  local current_branch
  current_branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "unknown")
  echo "📍 Branch where error occurred: $current_branch"
  echo ""

  # Check if in the middle of a merge conflict
  if [ -d ".git" ] && [ -f ".git/MERGE_HEAD" ]; then
    echo "⚠️  A Git Merge Conflict occurred on '$current_branch'!"
    echo "   To cancel the merge and return to a clean state, run:"
    echo "     git merge --abort"
    echo "   Or resolve the conflict in your editor and commit the merge."
  else
    echo "💡 What happened:"
    echo "   - The script stopped immediately (safe exit)."
    echo "   - Subsequent branches were NOT deployed."
    if [ "$current_branch" != "master" ]; then
      echo "   - Returning you safely to 'master'..."
      git checkout master >/dev/null 2>&1 || true
    fi
  fi
  echo "❌ ========================================================"
  exit "$exit_code"
}

load_branch_env() {
  local branch="$1"
  local env_file=".env.${branch}"
  if [ ! -f "$env_file" ]; then
    echo "❌ Error: Missing environment file '$env_file' for branch '$branch'."
    echo "   Refusing to deploy with a stale .env.local."
    exit 1
  fi
  cp "$env_file" .env.local
  echo "✅ Verified & loaded $env_file -> .env.local"
}

deploy_branch() {
  local branch="$1"
  local label="$2"

  echo ""
  echo "=========================================="
  echo "📦 Deploying $branch ($label)"
  echo "=========================================="
  git checkout "$branch"
  load_branch_env "$branch"
  git pull origin "$branch" || echo "⚠️  Warning: git pull origin $branch failed, continuing with local branch."
  echo "🔀 Merging master into $branch..."
  git merge master --no-edit
  echo "⬆️ Pushing $branch to origin..."
  git push origin "$branch"
  echo "🏗️ Building and deploying $branch..."
  bun run build
}

echo "🚀 =========================================="
echo "🚀 Starting Production Multi-Branch Deploy (target: $TARGET)"
echo "🚀 =========================================="

# 1. Ensure working directory is clean before starting
if [ -n "$(git status --porcelain)" ]; then
  echo "❌ Error: Working tree has uncommitted changes."
  echo "   Please commit or stash your changes before running deploy."
  exit 1
fi

# 2. Ensure we have the latest master
CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$CURRENT_BRANCH" != "master" ]; then
  echo "📌 Switching to master..."
  git checkout master
fi

echo "🔄 Pulling latest master..."
git pull origin master || echo "⚠️  Warning: git pull origin master failed, continuing with local master."

# 3. Deploy requested target(s)
case "$TARGET" in
  all)
    deploy_branch "puli-production" "埔里酒廠"
    echo "⏳ Cooling down 5s before next FTP session..."
    sleep 5
    deploy_branch "jinan-production" "濟南店"
    ;;
  puli)
    deploy_branch "puli-production" "埔里酒廠"
    ;;
  jinan)
    deploy_branch "jinan-production" "濟南店"
    ;;
  *)
    echo "❌ Unknown target '$TARGET'. Use: all (default), puli, or jinan."
    exit 1
    ;;
esac

# 4. Return to master
echo ""
echo "=========================================="
echo "🔄 Returning to master branch"
echo "=========================================="
git checkout master

echo ""
echo "🎉 ========================================================"
echo "🎉 Production deployment ($TARGET) completed successfully!"
echo "🎉 ========================================================"
