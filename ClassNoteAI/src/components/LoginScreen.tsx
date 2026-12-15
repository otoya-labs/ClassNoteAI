import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { User, ArrowRight, Loader2, AlertCircle } from 'lucide-react';
import s from './LoginScreen.module.css';

interface LoginScreenProps {
    onComplete: () => void;
}

export default function LoginScreen({ onComplete }: LoginScreenProps) {
    const { login, register } = useAuth();
    const [username, setUsername] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const handleLogin = async () => {
        if (!username.trim()) return;
        setIsLoading(true);
        setError(null);
        try {
            const exists = await login(username);
            if (!exists) {
                try {
                    await register(username);
                } catch {
                    setError('無法建立帳號，請稍後再試。');
                    return;
                }
            }
            onComplete();
        } catch {
            setError('無法讀取本機帳號，請稍後再試。');
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <div data-agent-id="auth.login" className={s.root}>
            <div className={s.card}>
                <div className={s.head}>
                    <div className={s.avatar}>
                        <User size={20} />
                    </div>
                    <h1 className={s.title}>歡迎使用 ClassNote AI</h1>
                    <p className={s.hint}>請輸入用戶名以繼續</p>
                </div>

                <div className={s.field}>
                    <input
                        data-agent-id="auth.username"
                        type="text"
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleLogin()}
                        placeholder="用戶名 (Username)"
                        className={s.input}
                        autoFocus
                    />
                </div>

                {error && (
                    <div className={s.error}>
                        <AlertCircle size={14} />
                        {error}
                    </div>
                )}

                <button
                    data-agent-id="auth.submit"
                    onClick={handleLogin}
                    disabled={isLoading || !username.trim()}
                    className={s.btn}
                >
                    {isLoading ? (
                        <>
                            <Loader2 size={14} className="animate-spin" />
                            處理中
                        </>
                    ) : (
                        <>
                            開始使用
                            <ArrowRight size={14} />
                        </>
                    )}
                </button>

                <p className={s.footnote}>課堂資料儲存在這部電腦。翻譯與 AI 服務可在設定中選擇。</p>
            </div>
        </div>
    );
}
