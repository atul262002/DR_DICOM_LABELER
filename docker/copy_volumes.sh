#!/bin/bash

current_dir=$(pwd)
deploy_dir=$(dirname $current_dir)
deploy_docker_dir=$deploy_dir/docker
deploy_docker_volumes_dir=$deploy_docker_dir/volumes
repo_dir=$(dirname $deploy_dir)

# Backend Volumes
backend_dir=$repo_dir/backend
backend_volume_dir=$backend_dir/volume
backend_volume_templates_dir=$backend_volume_dir/templates

backend_deploy_volume_dir=$deploy_docker_volumes_dir/swasth-backend/volume

cp -r $backend_volume_templates_dir $backend_deploy_volume_dir
echo "Backend templates directory copied successfully"
