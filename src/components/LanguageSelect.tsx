import { setLocalePref, t, useLocale, useLocalePref, type LocalePref } from "../i18n";

/** 设置窗口里的语言下拉。底部栏的语言选择已并入齿轮菜单（见 StatusBar）。 */
export default function LanguageSelect() {
  useLocale();
  const pref = useLocalePref();

  return (
    <select
      value={pref}
      onChange={(e) => setLocalePref(e.target.value as LocalePref)}
      aria-label="语言 / Language"
    >
      <option value="system">{t("跟随系统", "Follow system")}</option>
      <option value="zh" lang="zh-CN">中文</option>
      <option value="en" lang="en">English</option>
    </select>
  );
}
