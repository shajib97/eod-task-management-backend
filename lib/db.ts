import { createPool, type ConnectionOptions } from "mysql2/promise";

export const databaseConnectionOptions: ConnectionOptions = {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? "3306"),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    timezone: "Z",
};

export const db = createPool(databaseConnectionOptions);
// The driver queues this before the first statement on each new connection.
db.pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'", (error) => {
        if (error) connection.destroy();
    });
});
