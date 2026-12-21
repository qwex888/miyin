#!/usr/bin/env bash
# 一键发版：升版本 → 更新 CHANGELOG/manifest → 本地检测与构建（含本地签名 FPK）→ 提交 → 打 tag → 推送
# 推送 tag 后由 GitHub Actions「Build & Release」构建多架构 Docker、FPK 胖包并写入 Releases。
# 本地构建（含签名 FPK）在 commit/tag/push 之前完成：任何一步失败都不会推送 tag、不会触发 CI。
# 本地签名 FPK 输出到 dist/miyin-v<version>.fpk，供上传飞牛开发者后台。
# 用法:
#   pnpm release              # 交互选择 patch/minor/major
#   pnpm release -- patch     # 非交互
#   pnpm release -- 0.3.0     # 指定版本
#   SKIP_CHECKS=1 pnpm release -- patch
#   SKIP_SIGNED_FPK=1 pnpm release -- patch   # 跳过本地开发者证书签名包
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}✓${NC} $1"; }
warn()  { echo -e "${YELLOW}⚠${NC} $1"; }
error() { echo -e "${RED}✗${NC} $1" >&2; exit 1; }

REPO_URL="https://github.com/qwex888/miyin"
SKIP_CHECKS="${SKIP_CHECKS:-0}"
SKIP_SIGNED_FPK="${SKIP_SIGNED_FPK:-0}"
HAS_FPK_SCRIPT=0
[ -f "packaging/fnos/scripts/build-fpk.sh" ] && HAS_FPK_SCRIPT=1
ARG="${1:-}"

if [ -n "$(git status --porcelain)" ]; then
  error "工作区有未提交的更改，请先提交或暂存"
fi

BRANCH=$(git branch --show-current)
if [ "$BRANCH" != "main" ] && [ "$BRANCH" != "master" ]; then
  warn "当前分支: $BRANCH (不是 main/master)"
  if [ -z "$ARG" ]; then
    read -rp "是否继续? [y/N] " confirm
    [[ "$confirm" =~ ^[Yy]$ ]] || exit 0
  else
    error "非交互模式请在 main 分支发版"
  fi
fi

CURRENT=$(node -p "require('./package.json').version")
info "当前版本: v${CURRENT}"

IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"

if [ -n "$ARG" ]; then
  case "$ARG" in
    patch) NEW_VERSION="${MAJOR}.${MINOR}.$((PATCH + 1))" ;;
    minor) NEW_VERSION="${MAJOR}.$((MINOR + 1)).0" ;;
    major) NEW_VERSION="$((MAJOR + 1)).0.0" ;;
    *)
      NEW_VERSION="${ARG#v}"
      [[ "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]] || error "无效版本号: $ARG"
      ;;
  esac
else
  echo ""
  echo "选择版本类型:"
  echo "  1) patch  → v${MAJOR}.${MINOR}.$((PATCH + 1))"
  echo "  2) minor  → v${MAJOR}.$((MINOR + 1)).0"
  echo "  3) major  → v$((MAJOR + 1)).0.0"
  echo "  4) 自定义"
  echo ""
  read -rp "请选择 [1-4] (默认 1): " choice
  choice=${choice:-1}
  case $choice in
    1) NEW_VERSION="${MAJOR}.${MINOR}.$((PATCH + 1))" ;;
    2) NEW_VERSION="${MAJOR}.$((MINOR + 1)).0" ;;
    3) NEW_VERSION="$((MAJOR + 1)).0.0" ;;
    4)
      read -rp "输入版本号 (不带 v 前缀): " NEW_VERSION
      [[ "$NEW_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]] || error "无效的版本号格式"
      ;;
    *) error "无效选择" ;;
  esac
fi

TAG="v${NEW_VERSION}"

if git rev-parse "$TAG" &>/dev/null; then
  error "Tag ${TAG} 已存在"
fi

info "新版本: ${TAG}"
if [ -z "$ARG" ]; then
  echo ""
  read -rp "确认发布 ${TAG}? [y/N] " confirm
  [[ "$confirm" =~ ^[Yy]$ ]] || { warn "已取消"; exit 0; }
fi

# package.json
node -e "
  const fs=require('fs');
  const p='package.json';
  const j=JSON.parse(fs.readFileSync(p,'utf8'));
  j.version=process.argv[1];
  fs.writeFileSync(p, JSON.stringify(j,null,2)+'\n');
" "$NEW_VERSION"
info "已更新 package.json → ${NEW_VERSION}"

# CHANGELOG: Unreleased → 新版本段
TODAY=$(date +%Y-%m-%d)
python3 - "$NEW_VERSION" "$CURRENT" "$TODAY" <<'PY'
import re, sys
from pathlib import Path

new_ver, prev_ver, today = sys.argv[1], sys.argv[2], sys.argv[3]
path = Path("CHANGELOG.md")
text = path.read_text(encoding="utf-8")

m = re.search(r"(## \[Unreleased\]\n)(.*?)(\n## \[)", text, re.S)
if not m:
    print("CHANGELOG 缺少 [Unreleased] 段", file=sys.stderr)
    sys.exit(1)

body = m.group(2).strip()
if not body:
    body = "### Changed\n\n- 维护版本更新"

# 若目标版本段已存在则只清空 Unreleased，不重复插入
ver_header = f"## [{new_ver}]"
version_section = re.search(
    rf"^## \[{re.escape(new_ver)}\][^\n]*\n(.*?)(?=^## \[|\Z)", text, re.M | re.S
)
if version_section:
    body = version_section.group(1).strip()
    text = text[: m.start()] + m.group(1) + "\n" + m.group(3) + text[m.end() :]
else:
    inserted = f"{m.group(1)}\n{ver_header} - {today}\n\n{body}\n{m.group(3)}"
    text = text[: m.start()] + inserted + text[m.end() :]

# 重建尾部链接
hist = []
for line in text.splitlines():
    mm = re.match(r"^\[(\d+\.\d+\.\d+[^\]]*)\]: (https://.+)$", line)
    if not mm:
        continue
    ver = mm.group(1)
    if ver == new_ver:
        continue
    hist.append((ver, line))

text_body = re.sub(r"\n\[Unreleased\]:[\s\S]*\Z", "\n", text).rstrip() + "\n"
# 也去掉可能残留的仅版本链接尾
text_body = re.sub(
    r"\n(?:\[\d[^\n]*\]: https://github\.com/qwex888/miyin[^\n]*\n)+\Z",
    "\n",
    text_body,
).rstrip() + "\n\n"

links = [
    f"[Unreleased]: https://github.com/qwex888/miyin/compare/v{new_ver}...HEAD",
    f"[{new_ver}]: https://github.com/qwex888/miyin/compare/v{prev_ver}...v{new_ver}",
]
seen = {new_ver}
for ver, line in hist:
    if ver in seen:
        continue
    seen.add(ver)
    links.append(line)

path.write_text(text_body + "\n".join(links) + "\n", encoding="utf-8")
print(f"CHANGELOG → [{new_ver}]")

# 飞牛更新提示只保留用户摘要，限制条数和长度，避免照搬详细说明。
manifest_path = Path("packaging/fnos/miyin/manifest")
if manifest_path.is_file():
    notes = []
    for note in re.findall(r"^[-*][ \t]+(.+)$", body, re.M):
        note = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", note)
        note = re.sub(r"[（(][^()（）]*[)）]", "", note)
        # 仅移除成对格式标记，保留行内代码、配置名与通配符中的字面字符。
        note = re.sub(
            r"`([^`]+)`|(\*\*|__|~~)(.+?)\2|(?<![A-Za-z0-9])([*_])(\S(?:.*?\S)?)\4(?![A-Za-z0-9])",
            lambda match: match[1] or match[3] or match[5],
            note,
        )
        note = re.split(r"[。！？；;!?]", note, maxsplit=1)[0]
        note = re.sub(r"\s+", " ", note).strip(" ，,！!")
        if note and note not in notes:
            notes.append(note)
        if len(notes) == 3:
            break

    summary = "；".join(notes) + "。" if notes else "维护版本更新。"
    if len(summary) > 180:
        summary = summary[:179].rstrip(" ，,；;。") + "…"

    manifest = manifest_path.read_text(encoding="utf-8")
    manifest = re.sub(r"^version=.*$", f"version={new_ver}", manifest, flags=re.M)
    if re.search(r"^changelog=", manifest, re.M):
        manifest = re.sub(r"^changelog=.*$", lambda _: f"changelog={summary}", manifest, flags=re.M)
    else:
        manifest = manifest.rstrip("\n") + f"\nchangelog={summary}\n"
    manifest_path.write_text(manifest, encoding="utf-8")
    print(f"{manifest_path} → {new_ver}，更新说明：{summary}")
PY

chmod +x scripts/generate-release-notes.sh scripts/changelog-entry.sh
./scripts/generate-release-notes.sh "$NEW_VERSION" release_notes.md "$CURRENT"
info "已生成 release_notes.md（含 ${TAG} 相对 v${CURRENT} 的 commit 溯源）"

if [ "$SKIP_CHECKS" != "1" ]; then
  info "运行本地检测 (pnpm test)…"
  corepack enable >/dev/null 2>&1 || true
  pnpm test
  info "本地检测通过"
else
  warn "已跳过本地检测 (SKIP_CHECKS=1)"
fi

# 先构建、后发布：签名 FPK 与构建都在 commit/tag/push 之前完成，失败则本次不发版。
# 同一次发版只构建一次：签名 FPK 的 build-fpk.sh 会以 baseURL=/app/miyin/ 完整构建；
# 仅当跳过签名 FPK 或缺脚本时，才在检测阶段跑默认形态 pnpm build。
LOCAL_FPK_BUILT=0
NEED_DEFAULT_BUILD=0
if [ "$SKIP_SIGNED_FPK" = "1" ]; then
  warn "已跳过本地开发者证书签名 FPK (SKIP_SIGNED_FPK=1)"
  if [ "$SKIP_CHECKS" != "1" ]; then
    NEED_DEFAULT_BUILD=1
  fi
elif [ "$HAS_FPK_SCRIPT" = "1" ]; then
  info "使用本机飞牛开发者证书打包签名 FPK（发布前构建，上传飞牛开发者后台用）…"
  REQUIRE_FNPACK=1 SIGN_WITH_DEVELOPER_CERT=1 FPK_OUT="$ROOT/dist/miyin-v${NEW_VERSION}.fpk" \
    bash packaging/fnos/scripts/build-fpk.sh
  info "签名 FPK 已输出: dist/miyin-v${NEW_VERSION}.fpk"
  warn "本地 .output 当前为飞牛网关构建（baseURL=/app/miyin/）；本地预览前请重新执行 pnpm build"
  LOCAL_FPK_BUILT=1
else
  warn "未找到 packaging/fnos/scripts/build-fpk.sh，跳过本地签名 FPK"
  if [ "$SKIP_CHECKS" != "1" ]; then
    NEED_DEFAULT_BUILD=1
  fi
fi
if [ "$NEED_DEFAULT_BUILD" = "1" ]; then
  info "运行 pnpm build…"
  pnpm build
fi

# 本次发版需要提交的文件：git add 与上方脏文件白名单共用同一份清单。
# 将来新增「发版时要一起提交」的受跟踪文件时只改这里，无需改下面的校验逻辑。
RELEASE_FILES=(package.json packaging/fnos/miyin/manifest CHANGELOG.md release_notes.md)
RELEASE_FILES_RE="$(IFS='|'; echo "${RELEASE_FILES[*]}")"
# 检测/构建不得改动预期之外的受跟踪文件，保证本地签名包与即将提交的代码一致
UNEXPECTED="$(git status --porcelain | grep -Ev "^.. (${RELEASE_FILES_RE})$" || true)"
if [ -n "$UNEXPECTED" ]; then
  printf '%s\n' "$UNEXPECTED" >&2
  error "检测/构建阶段改动了预期之外的文件，已中止发版（未 commit / 未打 tag / 未 push）"
fi

git add "${RELEASE_FILES[@]}"
git commit -m "release: ${TAG}"
info "已提交 release: ${TAG}"

git tag -a "$TAG" -m "Release ${TAG}"
info "已创建 tag: ${TAG}"

git push origin "$BRANCH"
git push origin "$TAG"
info "已推送到远程"

echo ""
echo -e "${GREEN}🎉 发布已触发!${NC}"
echo "   版本: ${TAG}"
echo "   Actions: ${REPO_URL}/actions"
echo "   Releases: ${REPO_URL}/releases"
if [ "$LOCAL_FPK_BUILT" = "1" ]; then
  echo "   本地签名 FPK（发布前已构建）: dist/miyin-v${NEW_VERSION}.fpk"
fi
echo ""
echo "   CI 将依次：test-and-build → Docker 多架构推送 → FPK 胖包 → 创建 GitHub Release（含 miyin-${TAG}.fpk、latest.json）"
echo "   请勿在本地执行 gh release create；若失败可在 Actions 重跑「Build & Release」并输入 tag: ${TAG}"
echo ""
