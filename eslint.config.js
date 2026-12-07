import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'src-tauri/target/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
