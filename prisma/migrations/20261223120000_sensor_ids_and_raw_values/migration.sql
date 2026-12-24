-- CreateEnum
CREATE TYPE "SensorKind" AS ENUM ('TEMP', 'HUM', 'SOIL', 'LIGHT', 'TANK');

-- AlterTable
ALTER TABLE "readings" ADD COLUMN     "hum_raw" INTEGER,
ADD COLUMN     "light_raw" INTEGER,
ADD COLUMN     "soil_raw" INTEGER,
ADD COLUMN     "tank_raw" INTEGER,
ADD COLUMN     "temp_raw" INTEGER;

-- CreateTable
CREATE TABLE "sensors" (
    "id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "kind" "SensorKind" NOT NULL,
    "name" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "pin" TEXT NOT NULL,
    "raw_unit" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "formula" TEXT NOT NULL,
    "calibration" JSONB,
    "calibrated_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sensors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sensors_device_id_kind_key" ON "sensors"("device_id", "kind");

-- AddForeignKey
ALTER TABLE "sensors" ADD CONSTRAINT "sensors_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

