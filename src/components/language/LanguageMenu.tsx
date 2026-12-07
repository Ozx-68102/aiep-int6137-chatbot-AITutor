import {ChevronDown, Languages} from 'lucide-react';
import {type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState} from 'react';
import {locales, translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';

export function LanguageMenu({
  locale,
  onChange,
  variant = 'icon',
}: {
  locale: Locale;
  onChange: (locale: Locale) => void;
  variant?: 'icon' | 'current';
}) {
  const text = translations[locale];
  const current = locales.find((item) => item.id === locale);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  // 记录菜单先前是否处于展开状态，关闭时据此判断是否需要将焦点移回触发按钮，避免首次挂载时误触发。
  const wasOpenRef = useRef(false);

  function menuItems(): HTMLButtonElement[] {
    return Array.from(
      popupRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [],
    );
  }

  useEffect(() => {
    if (!open) {
      return;
    }

    function closeOnOutsidePointer(event: PointerEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') {
        return;
      }
      event.stopPropagation();
      setOpen(false);
    }

    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [open]);

  // 符合 ARIA role="menu" 的键盘无障碍约定：展开菜单时将焦点移入菜单项（优先聚焦当前选中语言），
  // 收起菜单时将焦点移回触发按钮。
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      const items = menuItems();
      const checked = items.find((item) => item.getAttribute('aria-checked') === 'true');
      const target = checked ?? items.at(0);
      if (target !== undefined) {
        target.focus();
      }
      return;
    }
    if (!wasOpenRef.current) {
      return;
    }
    wasOpenRef.current = false;
    // 浮层设为 inert 时浏览器可能将焦点重置回 body：仅在焦点落回 body 或仍停留在菜单内部时
    // 将焦点移回触发按钮；若因点击外部其他控件而关闭，焦点已落在新目标上，不主动转移焦点。
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      (active instanceof Node && menuRef.current?.contains(active))
    ) {
      triggerRef.current?.focus();
    }
  }, [open]);

  // 方向键导航：上下键循环切换选项，Home/End 跳转首尾项；选项仅有三项，无需实现首字母快速跳转。
  function onPopupKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = menuItems();
    if (items.length === 0) {
      return;
    }
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = index < 0 ? 0 : (index + 1) % items.length;
        break;
      case 'ArrowUp':
        next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next]?.focus();
  }

  return (
    <div className="relative ml-auto shrink-0" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        className={
          variant === 'current'
            ? 'btn min-w-36 justify-between border-base-300 bg-base-100 text-left hover:bg-base-200 active:bg-base-300'
            : 'btn btn-square border-base-300 bg-base-100 text-inherit hover:bg-base-200 active:bg-base-300'
        }
        aria-label={text.language}
        aria-expanded={open}
        aria-haspopup="menu"
        title={text.language}
        onClick={() => setOpen((currentOpen) => !currentOpen)}
      >
        {variant === 'current' ? (
          <span lang={htmlLang[locale]}>{current?.label}</span>
        ) : (
          <Languages aria-hidden="true" />
        )}
        {variant === 'current' ? (
          <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
        ) : null}
      </button>
      <div
        ref={popupRef}
        className={
          open
            ? 'absolute top-[calc(100%+0.35rem)] right-0 z-10 min-w-36 animate-in rounded-box border border-base-300 bg-base-100 shadow-lg fade-in slide-in-from-top-2 duration-200'
            : 'absolute top-[calc(100%+0.35rem)] right-0 z-10 hidden'
        }
        role="menu"
        aria-label={text.language}
        aria-hidden={!open}
        inert={!open}
        onKeyDown={onPopupKeyDown}
      >
        <ul className="menu w-full p-1.5" role="none">
          {locales.map((item) => (
            <li key={item.id} role="none">
              <button
                type="button"
                role="menuitemradio"
                lang={htmlLang[item.id]}
                className={item.id === locale ? 'menu-active' : undefined}
                aria-checked={item.id === locale}
                onClick={() => {
                  onChange(item.id);
                  setOpen(false);
                }}
              >
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
