CREATE TABLE IF NOT EXISTS "volume_ext4_features" (
	"volume_id" text NOT NULL,
	"mount_id" text NOT NULL,
	"host_id" text NOT NULL,
	"features" text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_ext4_features_volume_id_mount_id_pk" PRIMARY KEY("volume_id","mount_id")
);
