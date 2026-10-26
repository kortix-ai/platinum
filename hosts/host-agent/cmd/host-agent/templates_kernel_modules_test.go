package main

import "testing"

func TestKernelModuleProfileFromSteps(t *testing.T) {
	tests := []struct {
		name    string
		steps   []map[string]any
		want    string
		wantErr bool
	}{
		{name: "default", steps: nil, want: "runtime"},
		{
			name: "container",
			steps: []map[string]any{
				{"op": "apt", "packages": []string{"docker.io"}},
				{"op": "kernel_modules", "profile": "container"},
			},
			want: "container",
		},
		{name: "missing profile", steps: []map[string]any{{"op": "kernel_modules"}}, wantErr: true},
		{name: "unknown profile", steps: []map[string]any{{"op": "kernel_modules", "profile": "all"}}, wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := kernelModuleProfileFromSteps(test.steps)
			if test.wantErr {
				if err == nil {
					t.Fatalf("expected an error, got profile %q", got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got != test.want {
				t.Fatalf("got %q, want %q", got, test.want)
			}
		})
	}
}

// /from-build sends the profile as a payload field. An empty value comes from a
// control plane older than the field and keeps the historical runtime profile.
func TestContextKernelModuleProfile(t *testing.T) {
	for requested, want := range map[string]string{"": "runtime", "runtime": "runtime", "container": "container"} {
		got, err := contextKernelModuleProfile(requested)
		if err != nil || got != want {
			t.Fatalf("contextKernelModuleProfile(%q) = %q, %v; want %q", requested, got, err, want)
		}
	}
	if got, err := contextKernelModuleProfile("all"); err == nil {
		t.Fatalf("expected an error for profile %q, got %q", "all", got)
	}
}
