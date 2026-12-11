-- New card-lot profiles ship from Castle Hayne unless a location is saved.
-- Existing rows keep whatever location they already have.
ALTER TABLE "ExportProfile" ALTER COLUMN "itemLocationCity" SET DEFAULT 'Castle Hayne';
ALTER TABLE "ExportProfile" ALTER COLUMN "itemLocationState" SET DEFAULT 'NC';
ALTER TABLE "ExportProfile" ALTER COLUMN "itemLocationZip" SET DEFAULT '28429';
