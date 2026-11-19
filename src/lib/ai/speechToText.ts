/**
 * Speech-to-Text Service
 *
 * Uses the Web Speech API for browser-native voice recognition.
 */

export interface SpeechToTextOptions {
	continuous?: boolean;
	interimResults?: boolean;
	lang?: string;
	onResult?: (text: string, isFinal: boolean) => void;
	onError?: (error: string) => void;
	onEnd?: () => void;
}

export interface SpeechToTextService {
	start(): void;
	stop(): void;
	isListening(): boolean;
	isSupported(): boolean;
}

// Type declarations for Web Speech API (not fully typed in TypeScript)
interface SpeechRecognitionResult {
	readonly isFinal: boolean;
	readonly length: number;
	item(index: number): SpeechRecognitionAlternative;
	[index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionAlternative {
	readonly transcript: string;
	readonly confidence: number;
}

interface SpeechRecognitionResultList {
	readonly length: number;
	item(index: number): SpeechRecognitionResult;
	[index: number]: SpeechRecognitionResult;
}

interface WebSpeechRecognitionEvent extends Event {
	readonly results: SpeechRecognitionResultList;
}

interface WebSpeechRecognitionErrorEvent extends Event {
	readonly error: string;
}

interface WebSpeechRecognition extends EventTarget {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((event: WebSpeechRecognitionEvent) => void) | null;
	onerror: ((event: WebSpeechRecognitionErrorEvent) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
}

/**
 * Browser-native Speech Recognition using Web Speech API
 */
export function createBrowserSpeechToText(options: SpeechToTextOptions = {}): SpeechToTextService {
	const {
		continuous = true,
		interimResults = true,
		lang = 'en-US',
		onResult,
		onError,
		onEnd
	} = options;

	let recognition: WebSpeechRecognition | null = null;
	let listening = false;

	// Check if supported
	const SpeechRecognitionConstructor =
		(window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
	const supported = !!SpeechRecognitionConstructor;

	if (supported) {
		recognition = new SpeechRecognitionConstructor() as WebSpeechRecognition;
		recognition.continuous = continuous;
		recognition.interimResults = interimResults;
		recognition.lang = lang;

		recognition.onresult = (event: WebSpeechRecognitionEvent) => {
			const results = event.results;
			const lastResult = results[results.length - 1];
			if (lastResult) {
				const transcript = lastResult[0]?.transcript ?? '';
				const isFinal = lastResult.isFinal;
				onResult?.(transcript, isFinal);
			}
		};

		recognition.onerror = (event: WebSpeechRecognitionErrorEvent) => {
			console.error('[SPEECH] Recognition error:', event.error);
			onError?.(event.error);
		};

		recognition.onend = () => {
			listening = false;
			onEnd?.();
		};
	}

	return {
		start() {
			if (!recognition) {
				onError?.('Speech recognition not supported');
				return;
			}
			try {
				recognition.start();
				listening = true;
				console.log('[SPEECH] Started listening...');
			} catch (e) {
				// Already started or permission denied
				console.warn('[SPEECH] Could not start:', e);
			}
		},

		stop() {
			if (recognition && listening) {
				recognition.stop();
				listening = false;
				console.log('[SPEECH] Stopped listening');
			}
		},

		isListening() {
			return listening;
		},

		isSupported() {
			return supported;
		}
	};
}

/**
 * Check if Web Speech API is available
 */
export function isSpeechRecognitionSupported(): boolean {
	return !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}
