import type {Locale} from '../type/locale.ts';

/** 管理员控制台词条：账号列表、角色、重置密码与修改当前账号密码。 */
const zhCN = {
  adminConsole: '管理员控制台',
  role: '角色',
  roleChat: '学生',
  roleAdmin: '管理员',
  noAccounts: '暂无账号',
  refreshAccounts: '刷新账号列表',
  resetPassword: '重置密码',
  resetConfirm: '重置后，该账号将在所有设备上退出登录，需使用新密码重新登录。',
  passwordShownOnce: '新密码仅显示一次，请立即复制并妥善保存。',
  changeMyPassword: '修改我的密码',
  changeMyPasswordWarning: '修改成功后，所有设备都会退出登录，需要用新密码重新登录。',
  passwordHintAdmin:
    '长度为 8 至 128 个字符，仅支持英文字母、数字和常见英文符号（不含空格），且不能包含用户名',
};

export type AdminCopy = typeof zhCN;

const zhTW: AdminCopy = {
  adminConsole: '管理員控制台',
  role: '角色',
  roleChat: '學生',
  roleAdmin: '管理員',
  noAccounts: '暫無帳號',
  refreshAccounts: '重新整理帳號列表',
  resetPassword: '重設密碼',
  resetConfirm: '重設後，該帳號將在所有裝置上登出，需使用新密碼重新登入。',
  passwordShownOnce: '新密碼僅顯示一次，請立即複製並妥善保存。',
  changeMyPassword: '修改我的密碼',
  changeMyPasswordWarning: '修改成功後，所有裝置都會登出，需要用新密碼重新登入。',
  passwordHintAdmin:
    '長度為 8 至 128 個字元，僅支援英文字母、數字與常見英文符號（不含空格），且不能包含使用者名稱',
};

const en: AdminCopy = {
  adminConsole: 'Admin console',
  role: 'Role',
  roleChat: 'Student',
  roleAdmin: 'Admin',
  noAccounts: 'No accounts yet',
  refreshAccounts: 'Refresh account list',
  resetPassword: 'Reset password',
  resetConfirm:
    'Resetting the password will sign this account out on all devices. The new password will be required to log in again.',
  passwordShownOnce: 'This password is shown only once. Please copy and save it now.',
  changeMyPassword: 'Change my password',
  changeMyPasswordWarning:
    'After the change, every device will be signed out and will need the new password to log in again.',
  passwordHintAdmin:
    '8 to 128 characters; letters, numbers, and standard ASCII symbols only (no spaces), and must not contain your username',
};

export const admin: Record<Locale, AdminCopy> = {'zh-CN': zhCN, 'zh-TW': zhTW, en};
