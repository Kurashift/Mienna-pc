import { useEffect, useState } from "react";
import { Trash2, X } from "lucide-react";
import type {
  PersonalListColorKey,
  PersonalListIconKey,
} from "../api/client";
import { backdropCloseProps } from "../utils/backdropClose";
import {
  PERSONAL_LIST_COLORS,
  PERSONAL_LIST_ICONS,
  getPersonalListColor,
} from "./personalListTheme";

export interface PersonalListEditorDraft {
  name: string;
  colorKey: PersonalListColorKey;
  iconKey: PersonalListIconKey;
}

interface PersonalListEditorModalProps {
  mode: "create" | "edit";
  initialName?: string;
  initialColorKey?: PersonalListColorKey;
  initialIconKey?: PersonalListIconKey;
  canDelete?: boolean;
  onDelete?: () => void;
  onSubmit: (draft: PersonalListEditorDraft) => Promise<void> | void;
  onClose: () => void;
}

/**
 * 与手机端 Mihon Vienna `PersonalListEditorDialog` 1:1 对齐的清单新建/编辑弹窗：
 * 支持自定义名称 + 8 色配色 + 8 款图标，复用于「清单」页与全站「加入清单」弹窗。
 */
export function PersonalListEditorModal({
  mode,
  initialName = "",
  initialColorKey = "amber",
  initialIconKey = "flag",
  canDelete = false,
  onDelete,
  onSubmit,
  onClose,
}: PersonalListEditorModalProps) {
  const [name, setName] = useState(initialName);
  const [colorKey, setColorKey] =
    useState<PersonalListColorKey>(initialColorKey);
  const [iconKey, setIconKey] = useState<PersonalListIconKey>(initialIconKey);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await onSubmit({ name: trimmed, colorKey, iconKey });
    } finally {
      setSubmitting(false);
    }
  };

  const activeColor = getPersonalListColor(colorKey);

  return (
    <div
      {...backdropCloseProps(onClose)}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-on-surface">
            {mode === "create" ? "新建清单" : "编辑清单"}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <input
          type="text"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="清单名称"
          className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
        />

        <div className="flex flex-col gap-2">
          <span className="text-[11px] text-on-surface-variant">配色</span>
          <div className="flex flex-wrap gap-2">
            {PERSONAL_LIST_COLORS.map((c) => {
              const selected = colorKey === c.key;
              return (
                <button
                  key={c.key}
                  type="button"
                  title={c.label}
                  onClick={() => setColorKey(c.key)}
                  className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-transform ${
                    selected
                      ? `ring-2 ring-offset-2 ring-offset-surface-container-high ${c.ringClass} scale-105`
                      : "opacity-80 hover:opacity-100"
                  }`}
                >
                  <span className={`h-5 w-5 rounded-full ${c.dotClass}`} />
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-[11px] text-on-surface-variant">图标</span>
          <div className="grid grid-cols-8 gap-1.5">
            {PERSONAL_LIST_ICONS.map(({ key, label, Icon }) => {
              const selected = iconKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  title={label}
                  onClick={() => setIconKey(key)}
                  className={`flex h-8 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                    selected
                      ? `${activeColor.softBgClass} ${activeColor.textClass}`
                      : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  <Icon className="h-4 w-4" />
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          {canDelete && onDelete ? (
            <button
              type="button"
              onClick={onDelete}
              className="flex cursor-pointer items-center gap-1 rounded-full px-3 py-1.5 text-xs text-error transition-colors hover:bg-error-container hover:text-on-error-container"
            >
              <Trash2 className="h-3.5 w-3.5" />
              删除清单
            </button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!name.trim() || submitting}
              className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
            >
              保存
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
