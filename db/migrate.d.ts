export declare function ensureDatabaseExists(connectionString: string): Promise<void>;
export declare function runMigrations(connectionString: string, mode?: 'up' | 'reset', quiet?: boolean): Promise<void>;
