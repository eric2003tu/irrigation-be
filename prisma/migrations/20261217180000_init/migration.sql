-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "PumpMode" AS ENUM ('ON', 'OFF', 'AUTO');

-- CreateEnum
CREATE TYPE "CommandSource" AS ENUM ('MANUAL', 'PREDICTION');

-- CreateEnum
CREATE TYPE "CommandResult" AS ENUM ('STARTED', 'REFUSED');

-- CreateEnum
CREATE TYPE "IrrigationSource" AS ENUM ('RULE', 'MANUAL', 'PREDICTION');

-- CreateEnum
CREATE TYPE "StopReason" AS ENUM ('TARGET_REACHED', 'MAX_TIME', 'TANK_EMPTY', 'SENSOR_FAULT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AlertType" AS ENUM ('TANK_EMPTY', 'SOIL_CRITICAL', 'SOIL_SENSOR_FAULT', 'DHT_SENSOR_FAULT', 'PUMP_NO_EFFECT', 'DEVICE_OFFLINE');

-- CreateTable
CREATE TABLE "devices" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen" TIMESTAMP(3),
    "config" JSONB,

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "readings" (
    "id" BIGSERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "temp_c" DOUBLE PRECISION,
    "hum_pct" DOUBLE PRECISION,
    "light_lux" DOUBLE PRECISION,
    "soil_pct" DOUBLE PRECISION,
    "tank_pct" DOUBLE PRECISION,
    "pump_on" BOOLEAN NOT NULL DEFAULT false,
    "state" TEXT,
    "sensor_fault" BOOLEAN NOT NULL DEFAULT false,
    "uid" TEXT,

    CONSTRAINT "readings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pump_commands" (
    "id" SERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "mode" "PumpMode" NOT NULL,
    "source" "CommandSource" NOT NULL DEFAULT 'MANUAL',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3),
    "consumed_at" TIMESTAMP(3),
    "result" "CommandResult",
    "reason" TEXT,

    CONSTRAINT "pump_commands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "predictions" (
    "id" SERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "target_ts" TIMESTAMP(3) NOT NULL,
    "horizon_min" INTEGER NOT NULL DEFAULT 30,
    "soil_pct_pred" DOUBLE PRECISION NOT NULL,
    "model_version" TEXT NOT NULL,

    CONSTRAINT "predictions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "irrigations" (
    "id" SERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "duration_sec" INTEGER NOT NULL,
    "source" "IrrigationSource" NOT NULL,
    "command_id" INTEGER,
    "soil_before" DOUBLE PRECISION,
    "soil_after" DOUBLE PRECISION,
    "stop_reason" "StopReason" NOT NULL,
    "uid" TEXT,

    CONSTRAINT "irrigations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alerts" (
    "id" SERIAL NOT NULL,
    "device_id" TEXT NOT NULL,
    "type" "AlertType" NOT NULL,
    "message" TEXT NOT NULL,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),

    CONSTRAINT "alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "readings_device_id_ts_idx" ON "readings"("device_id", "ts");

-- CreateIndex
CREATE UNIQUE INDEX "readings_device_id_uid_key" ON "readings"("device_id", "uid");

-- CreateIndex
CREATE INDEX "pump_commands_device_id_created_at_idx" ON "pump_commands"("device_id", "created_at");

-- CreateIndex
CREATE INDEX "predictions_device_id_target_ts_idx" ON "predictions"("device_id", "target_ts");

-- CreateIndex
CREATE INDEX "irrigations_device_id_started_at_idx" ON "irrigations"("device_id", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "irrigations_device_id_uid_key" ON "irrigations"("device_id", "uid");

-- CreateIndex
CREATE INDEX "alerts_device_id_resolved_at_idx" ON "alerts"("device_id", "resolved_at");

-- AddForeignKey
ALTER TABLE "readings" ADD CONSTRAINT "readings_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pump_commands" ADD CONSTRAINT "pump_commands_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "irrigations" ADD CONSTRAINT "irrigations_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "irrigations" ADD CONSTRAINT "irrigations_command_id_fkey" FOREIGN KEY ("command_id") REFERENCES "pump_commands"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

