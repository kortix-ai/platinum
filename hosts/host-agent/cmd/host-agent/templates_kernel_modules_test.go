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
