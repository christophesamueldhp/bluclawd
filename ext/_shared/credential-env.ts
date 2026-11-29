const CREDENTIAL_WORD = /(KEYS?|SECRETS?|TOKENS?|PASSWORD|PASSWD|CREDENTIALS?)$|^PASS$/i;

export const namesCredential = (name: string): boolean =>
	name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).some((word) => CREDENTIAL_WORD.test(word));
