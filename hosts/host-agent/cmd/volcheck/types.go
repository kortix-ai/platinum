package main

// dbCommit is a volume_commits row (see the query in main.go).
type dbCommit struct {
	ID          string   `json:"id"`
	VolumeID    string   `json:"volume_id"`
	OrgID       string   `json:"org_id"`
	Kind        string   `json:"kind"`
	Seq         *int64   `json:"seq"`
	OnHead      bool     `json:"on_head"`
	Parent      string   `json:"parent_id"`
	Base        string   `json:"base_id"`
	Merged      []string `json:"merged_from"`
	MountID     string   `json:"mount_id"`
	SandboxID   string   `json:"sandbox_id"`
	SubPath     string   `json:"sub_path"`
	ImageSha    string   `json:"image_sha"`
	IndexSha    string   `json:"index_sha"`
	SizeBytes   int64    `json:"size_bytes"`
	S3Written   bool     `json:"s3_written"`
	MetaFlushed bool     `json:"meta_flushed"`
	Purged      bool     `json:"purged"`
	CreatedAt   string   `json:"created_at"`
	FileCount   int64    `json:"file_count"`
}

// tree is what the scan read for one commit, from S3 alone.
type tree struct {
	Commit string             `json:"commit"`
	Volume string             `json:"volume"`
	Err    string             `json:"err,omitempty"`
	Files  map[string]*parsed `json:"files"`
	Dirs   []string           `json:"dirs,omitempty"`
}
