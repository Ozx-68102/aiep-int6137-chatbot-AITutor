import {useEffect, useState} from 'react';
import {translations} from '../../i18n/index.ts';
import {htmlLang, type Locale} from '../../type/locale.ts';
import {
  loadPasswordStrength,
  passwordStrength,
  passwordStrengthReady,
} from './password-strength.ts';

// 各强度档位配色采用 daisyUI 语义色（aiep 主题下 error 对应 red-600、success 对应 emerald-600、
// primary 对应 emerald-900）：最低档使用错误红色，次低档使用中性灰，较高两档使用深浅两级主题绿色。
const segmentClasses = ['bg-error', 'bg-stone-400', 'bg-success', 'bg-primary'];
const labelClasses = ['text-error', 'text-stone-500', 'text-success', 'text-primary'];

/**
 * 密码强度指示器：由 4 格进度条与档位文字标签组成，点亮前 score + 1 格。
 * 该组件仅提供强度参考提示，不阻止表单提交；密码为空或评估词典尚未加载完成时不渲染。
 *
 * zxcvbn 词典体积较大，组件挂载后即在后台异步加载，加载完成后更新状态触发渲染，
 * 避免词典就绪前展示不准确的评估档位。
 */
export function PasswordStrength({
  locale,
  password,
  username,
}: {
  locale: Locale;
  password: string;
  username: string | null;
}) {
  const text = translations[locale];
  const [ready, setReady] = useState(passwordStrengthReady);

  useEffect(() => {
    if (passwordStrengthReady()) {
      return;
    }
    let cancelled = false;
    loadPasswordStrength()
      .then(() => {
        if (!cancelled) {
          setReady(true);
        }
      })
      .catch(() => {
        // 词典加载失败时隐藏强度指示器，不影响修改密码提交流程与服务端密码策略校验；
        // 组件下次挂载时会重新尝试加载。
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (password === '') {
    return null;
  }
  const score = ready ? passwordStrength(password, username) : null;
  if (score === null) {
    return null;
  }
  const labels = [text.strengthTooWeak, text.strengthWeak, text.strengthFair, text.strengthStrong];
  const filled = `h-1.5 w-full rounded-full transition-colors duration-150 ease-out motion-reduce:transition-none ${segmentClasses[score]}`;
  const empty =
    'h-1.5 w-full rounded-full bg-base-300 transition-colors duration-150 ease-out motion-reduce:transition-none';

  return (
    <div className="flex items-center gap-2" role="status">
      <div className="flex w-40 gap-1" aria-hidden="true">
        <span className={filled} />
        <span className={score >= 1 ? filled : empty} />
        <span className={score >= 2 ? filled : empty} />
        <span className={score >= 3 ? filled : empty} />
      </div>
      <span className={`text-xs ${labelClasses[score]}`} lang={htmlLang[locale]}>
        {labels[score]}
      </span>
    </div>
  );
}
